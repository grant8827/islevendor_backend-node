import crypto from 'node:crypto';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { Order, OrderPackage, PackageStatus, Prisma, PrismaClient } from '@prisma/client';
import { env } from '../env.js';
import { HttpError } from '../middleware/errorHandler.js';
import { PACKAGE_TYPES } from './productShipping.js';
import type { OrderAccess } from './orderAccess.js';

// Shipments and packages. An order is one shipment — one business's part of
// a checkout — and holds one or more packages, each a physical box with its
// own tracking number, label, status and scan history.
//
//   shipment number  ISD-00001258, given when the seller first sets up the
//                    packages (only possible once the order is paid)
//   tracking number  ISD-00001258-02: the shipment plus the package's place;
//                    places are never reused, so a number never changes box
//   label code       what the QR carries: unguessable, worked out from a
//                    server secret, the package and the label's version.
//                    No customer details. Replacing a label bumps the
//                    version, so the old code stops scanning.
//
// IsleDash orders need every label printed and confirmed attached before the
// seller can mark the order ready; drivers then scan each package at pickup
// and again at the door. Orders from before this existed have no packages
// and keep the old one-label flow.

type Db = PrismaClient | Prisma.TransactionClient;

/** At most this many boxes in one shipment. */
export const MAX_PACKAGES = 50;

/** Every status but CANCELLED: the packages that have to go. */
export const isActive = (p: Pick<OrderPackage, 'status'>) => p.status !== 'CANCELLED';

export const shipmentNumberOf = (n: bigint | number) => `ISD-${String(n).padStart(8, '0')}`;
export const trackingNumberOf = (shipment: string, sequence: number) => `${shipment}-${String(sequence).padStart(2, '0')}`;

/** Gives the order its shipment number if it hasn't one yet; returns it. */
export async function ensureShipmentNumber(db: Db, order: Pick<Order, 'id' | 'shipmentNumber'>): Promise<string> {
  if (order.shipmentNumber) return order.shipmentNumber;
  const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`SELECT nextval('shipment_number_seq') AS n`;
  const number = shipmentNumberOf(n);
  // Two first saves at once: only one number sticks, both read it back.
  await db.order.updateMany({ where: { id: order.id, shipmentNumber: null }, data: { shipmentNumber: number } });
  const { shipmentNumber } = await db.order.findUniqueOrThrow({ where: { id: order.id }, select: { shipmentNumber: true } });
  return shipmentNumber!;
}

// Derived rather than JWT_SECRET itself, like lib/pickupToken.ts, so a label
// code can never stand in for (or be forged from) a login token.
const labelKey = () => crypto.createHmac('sha256', env.JWT_SECRET).update('islevendor:package-label:v1').digest();

/** The code a package's current label carries. */
export function labelCodeOf(pkg: Pick<OrderPackage, 'id' | 'labelVersion'>): string {
  return crypto.createHmac('sha256', labelKey()).update(`${pkg.id}:${pkg.labelVersion}`).digest('base64url').slice(0, 26);
}

/** How a scanned code is looked up: only its hash is stored. */
export const hashLabelCode = (code: string) => crypto.createHash('sha256').update(code).digest('hex');

/** A plausible label code: what the scan endpoint accepts before looking it up. */
export const labelCodeSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{20,40}$/, 'That isn’t an IsleDash package label');

// ─── What a seller sends for its packages ────────────────────────────────

const inches = z.number().positive().max(1_000).nullable().optional();
export const packageInputSchema = z.object({
  // An existing package's place; left out for a new box.
  sequence: z.number().int().positive().optional(),
  weightLb: z.number().min(0).max(10_000),
  lengthIn: inches,
  widthIn: inches,
  heightIn: inches,
  packageType: z.enum(PACKAGE_TYPES).nullable().optional(),
  isFragile: z.boolean().optional(),
  isPerishable: z.boolean().optional(),
  needsRefrigeration: z.boolean().optional(),
  handlingNote: z.string().trim().max(300).nullable().optional(),
  contents: z.string().trim().max(300).nullable().optional(),
});
export const packagesInputSchema = z.object({ packages: z.array(packageInputSchema).min(1, 'A shipment needs at least one package').max(MAX_PACKAGES) });
export type PackageInput = z.infer<typeof packageInputSchema>;

export const packageData = (p: PackageInput) => ({
  weightLb: p.weightLb,
  lengthIn: p.lengthIn ?? null,
  widthIn: p.widthIn ?? null,
  heightIn: p.heightIn ?? null,
  packageType: p.packageType ?? null,
  isFragile: p.isFragile ?? false,
  isPerishable: p.isPerishable ?? false,
  needsRefrigeration: p.needsRefrigeration ?? false,
  handlingNote: p.handlingNote || null,
  contents: p.contents || null,
});

// ─── A first guess at the boxes, from what was bought ────────────────────

type Num = { toString(): string } | number | null | undefined;
const dec = (v: Num) => (v === null || v === undefined ? null : new Decimal(v.toString()));

interface ProductForPackage {
  weightLb: Num;
  packagingWeightLb: Num;
  packageLengthIn: Num;
  packageWidthIn: Num;
  packageHeightIn: Num;
  packageType: string | null;
  isFragile: boolean;
  isPerishable: boolean;
  needsRefrigeration: boolean;
}

const PRODUCT_FIELDS = {
  weightLb: true,
  packagingWeightLb: true,
  packageLengthIn: true,
  packageWidthIn: true,
  packageHeightIn: true,
  packageType: true,
  isFragile: true,
  isPerishable: true,
  needsRefrigeration: true,
} as const;

/**
 * One package per line bought: the product's packed weight times the
 * quantity, its box size and handling. Nothing is assumed to share a box;
 * the seller confirms or changes these before printing labels. A product
 * with no weight on file starts at 0 lb, which must be filled in.
 */
export async function suggestedPackages(db: Db, orderId: string): Promise<PackageInput[]> {
  const items = await db.orderItem.findMany({
    where: { orderId },
    orderBy: { createdAt: 'asc' },
    select: {
      title: true,
      quantity: true,
      shopProduct: { select: PRODUCT_FIELDS },
      storeListing: { select: { masterProduct: { select: PRODUCT_FIELDS } } },
    },
  });
  return items.map((item) => {
    const p: ProductForPackage | null = item.shopProduct ?? item.storeListing?.masterProduct ?? null;
    const unit = (dec(p?.weightLb) ?? new Decimal(0)).plus(dec(p?.packagingWeightLb) ?? 0);
    const num = (v: Num) => (dec(v) ? Number(dec(v)) : null);
    return {
      weightLb: Number(unit.times(item.quantity).toDecimalPlaces(2)),
      lengthIn: num(p?.packageLengthIn),
      widthIn: num(p?.packageWidthIn),
      heightIn: num(p?.packageHeightIn),
      packageType: (p?.packageType as PackageInput['packageType']) ?? null,
      isFragile: p?.isFragile ?? false,
      isPerishable: p?.isPerishable ?? false,
      needsRefrigeration: p?.needsRefrigeration ?? false,
      handlingNote: null,
      contents: `${item.quantity} × ${item.title}`.slice(0, 300),
    };
  });
}

// ─── Packed against quoted ───────────────────────────────────────────────

export interface PackedSummary {
  weightLb: Decimal;
  longestSideIn: Decimal | null;
  refrigerated: boolean;
}

export function packedSummary(packages: Pick<OrderPackage, 'status' | 'weightLb' | 'lengthIn' | 'widthIn' | 'heightIn' | 'needsRefrigeration'>[]): PackedSummary {
  const live = packages.filter(isActive);
  const sides = live.flatMap((p) => [p.lengthIn, p.widthIn, p.heightIn]).map(dec).filter((d): d is Decimal => d !== null);
  return {
    weightLb: live.reduce((sum, p) => sum.plus(p.weightLb.toString()), new Decimal(0)),
    longestSideIn: sides.length ? Decimal.max(...sides) : null,
    refrigerated: live.some((p) => p.needsRefrigeration),
  };
}

/**
 * Why the packages as packed would cost more to deliver than IsleDash
 * quoted, or null. Small differences don't count: more than 10% and over a
 * pound heavier, a side over 2 inches longer, or newly needing a cold box.
 * An order quoted without a weight (products with none on file) has nothing
 * to exceed.
 */
export function quoteExcess(order: Pick<Order, 'deliveryMethod' | 'deliveryWeightLb' | 'packageLongestSideIn' | 'needsRefrigeration'>, packed: PackedSummary): string | null {
  if (order.deliveryMethod !== 'ISLEDASH') return null;
  const quotedWeight = dec(order.deliveryWeightLb);
  if (quotedWeight && quotedWeight.greaterThan(0)) {
    const extra = packed.weightLb.minus(quotedWeight);
    if (extra.greaterThan(1) && packed.weightLb.greaterThan(quotedWeight.times(1.1))) {
      return `The packages weigh ${packed.weightLb.toString()} lb; the delivery was priced for ${quotedWeight.toString()} lb`;
    }
  }
  const quotedSide = dec(order.packageLongestSideIn);
  if (quotedSide && packed.longestSideIn && packed.longestSideIn.minus(quotedSide).greaterThan(2)) {
    return `A package is ${packed.longestSideIn.toString()} in long; the delivery was priced for ${quotedSide.toString()} in`;
  }
  if (packed.refrigerated && !order.needsRefrigeration) return 'A package needs refrigeration, which the delivery wasn’t priced for';
  return null;
}

// ─── What each person sees ───────────────────────────────────────────────

const numberOrNull = (v: Num) => (v === null || v === undefined ? null : Number(v));

/**
 * A package for `access`. Nobody gets the label code here: a seller gets it
 * only from the labels endpoint, to print. A customer sees tracking numbers
 * and progress, not handling notes or what's in which box.
 */
export function packageView(p: OrderPackage, access: OrderAccess) {
  const base = {
    id: p.id,
    sequence: p.sequence,
    trackingNumber: p.trackingNumber,
    status: p.status,
    pickedUpAt: p.pickedUpAt,
    deliveredAt: p.deliveredAt,
  };
  if (access === 'CUSTOMER' || access === 'RESELLER') return base;
  const physical = {
    ...base,
    packageType: p.packageType,
    weightLb: numberOrNull(p.weightLb),
    lengthIn: numberOrNull(p.lengthIn),
    widthIn: numberOrNull(p.widthIn),
    heightIn: numberOrNull(p.heightIn),
    isFragile: p.isFragile,
    isPerishable: p.isPerishable,
    needsRefrigeration: p.needsRefrigeration,
    handlingNote: p.handlingNote,
    exceptionReason: p.exceptionReason,
    exceptionNote: p.exceptionNote,
  };
  if (access === 'DRIVER') return physical;
  return {
    ...physical,
    contents: p.contents,
    labelVersion: p.labelVersion,
    labelGeneratedAt: p.labelGeneratedAt,
    exceptionAt: p.exceptionAt,
    cancelledReason: p.cancelledReason,
  };
}

/** Moves the order's packages in `from` to `to`, in the same transaction as the order's own change. */
export async function movePackages(db: Db, orderId: string, from: PackageStatus[], to: PackageStatus, extra: Prisma.OrderPackageUpdateManyMutationInput = {}) {
  return db.orderPackage.updateMany({ where: { orderId, status: { in: from } }, data: { status: to, ...extra } });
}

/** The tracking numbers of active packages not yet in one of `done`, for an error message. */
export function outstanding(packages: Pick<OrderPackage, 'status' | 'trackingNumber'>[], done: PackageStatus[]): string[] {
  return packages.filter((p) => isActive(p) && !done.includes(p.status)).map((p) => p.trackingNumber);
}

export const listOutstanding = (numbers: string[]) => (numbers.length > 3 ? `${numbers.slice(0, 3).join(', ')} and ${numbers.length - 3} more` : numbers.join(', '));

/** For a 409 when an order's packages aren't where they need to be. */
export function assertAll(packages: Pick<OrderPackage, 'status' | 'trackingNumber'>[], done: PackageStatus[], message: string) {
  const left = outstanding(packages, done);
  if (left.length) throw new HttpError(409, `${message}: ${listOutstanding(left)}`);
}
