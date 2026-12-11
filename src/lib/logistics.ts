import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { CourierProvider, Order, PickupLocation } from '@prisma/client';
import { prisma } from './prisma.js';
import { HttpError } from '../middleware/errorHandler.js';
import { PARISHES } from './parishes.js';
import { PACKAGE_TYPES } from './productShipping.js';

// Seller logistics: where drivers collect from (pickup locations), boxes a
// business reuses (packaging templates), the outside couriers it uses for
// its own deliveries, and when a pickup happens (modules/logistics).

export type Owner = { shopId: string } | { warehouseId: string };
export const ownerOf = (o: { shopId: string | null; warehouseId: string | null }): Owner => (o.shopId ? { shopId: o.shopId } : { warehouseId: o.warehouseId! });
export const ownerWhere = (owner: Owner) => ('shopId' in owner ? { shopId: owner.shopId } : { warehouseId: owner.warehouseId });

/** The order's seller, as the owner of its logistics records. An affiliate order's seller is its warehouse. */
export const orderOwner = (order: Pick<Order, 'shopId' | 'warehouseId'>): Owner => ownerOf(order);

/** That `pickupLocationId` (when given) is one of `owner`'s active locations. */
export async function assertLocationOf(pickupLocationId: string | null | undefined, owner: Owner) {
  if (!pickupLocationId) return;
  const loc = await prisma.pickupLocation.findFirst({ where: { id: pickupLocationId, ...ownerWhere(owner), isActive: true } });
  if (!loc) throw new HttpError(400, 'That pickup location isn’t one of yours');
}

const text = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v ? v : null));
const lat = z.number().min(17.5).max(18.7).nullable().optional();
const lng = z.number().min(-78.5).max(-76).nullable().optional();

export const pickupLocationSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    contactName: text(120),
    phoneNumber: text(30),
    addressLine: z.string().trim().min(3).max(200),
    community: text(80),
    town: text(80),
    parish: z.enum(PARISHES),
    landmark: text(160),
    // A pin in Jamaica, from the map picker.
    latitude: lat,
    longitude: lng,
    openingHours: text(200),
    instructions: text(500),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => (v.latitude == null) === (v.longitude == null), { message: 'Give both the latitude and the longitude, or neither' });

const inches = z.number().positive().max(1_000);
export const packagingTemplateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  packageType: z.enum(PACKAGE_TYPES),
  emptyWeightLb: z.number().min(0).max(1_000),
  lengthIn: inches,
  widthIn: inches,
  heightIn: inches,
  innerLengthIn: inches.nullable().optional(),
  innerWidthIn: inches.nullable().optional(),
  innerHeightIn: inches.nullable().optional(),
  maxWeightLb: z.number().positive().max(10_000).nullable().optional(),
  maxItems: z.number().int().positive().max(10_000).nullable().optional(),
  categories: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  handlingNote: text(300),
  isActive: z.boolean().optional(),
});

const money = z.number().min(0).max(10_000_000).nullable().optional();
export const courierProviderSchema = z
  .object({
    companyName: z.string().trim().min(1).max(120),
    contactName: text(120),
    phoneNumber: text(30),
    email: z.string().trim().email().max(200).nullable().optional().or(z.literal('').transform(() => null)),
    website: z.string().trim().url().regex(/^https:\/\//i, 'Use an https:// link').max(300).nullable().optional().or(z.literal('').transform(() => null)),
    // https://courier.example/track?n={tracking}
    trackingUrlTemplate: z
      .string()
      .trim()
      .max(300)
      .regex(/^https:\/\/[^\s]+$/i, 'Use an https:// link')
      .refine((v) => v.includes('{tracking}'), 'Put {tracking} where the tracking number goes')
      .nullable()
      .optional()
      .or(z.literal('').transform(() => null)),
    rateMethod: z.enum(['FIXED', 'WEIGHT', 'DISTANCE', 'PARISH', 'CUSTOM']),
    fixedFeeJmd: money,
    includedWeightLb: z.number().min(0).max(10_000).nullable().optional(),
    perLbJmd: money,
    perKmJmd: money,
    parishFees: z.record(z.enum(PARISHES), z.number().min(0).max(10_000_000)).nullable().optional(),
    parishes: z.array(z.enum(PARISHES)).max(14).default([]),
    maxWeightLb: z.number().positive().max(100_000).nullable().optional(),
    maxLengthIn: z.number().positive().max(1_000).nullable().optional(),
    deliveryTime: text(120),
    instructions: text(500),
    isActive: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    // Buyers may choose it at checkout, at these rates (lib/itemDelivery.ts).
    offeredAtCheckout: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.offeredAtCheckout && v.rateMethod === 'CUSTOM') {
      ctx.addIssue({ code: 'custom', path: ['offeredAtCheckout'], message: 'A courier that quotes each time has no price to show buyers — set its rates first' });
    }
    const need = (field: keyof typeof v, why: string) => v[field] == null && ctx.addIssue({ code: 'custom', path: [field], message: why });
    if (v.rateMethod === 'FIXED') need('fixedFeeJmd', 'Enter the fixed fee');
    if (v.rateMethod === 'WEIGHT') need('perLbJmd', 'Enter the charge per pound');
    if (v.rateMethod === 'DISTANCE') need('perKmJmd', 'Enter the charge per km');
    if (v.rateMethod === 'PARISH' && !Object.keys(v.parishFees ?? {}).length) ctx.addIssue({ code: 'custom', path: ['parishFees'], message: 'Enter a fee for at least one parish' });
  });

// ─── A courier's price ───────────────────────────────────────────────────

export interface CourierJob {
  weightLb?: number | null;
  distanceKm?: number | null;
  parish?: string | null;
  longestSideIn?: number | null;
}

/**
 * What the courier would charge, from the rates the business entered, or
 * why it can't say (custom quotes, a parish it doesn't serve, too heavy).
 * A guide for the business's own records — the customer's price is set at
 * checkout.
 */
export function courierQuote(c: CourierProvider, job: CourierJob): { feeJmd: string | null; reason: string | null } {
  const no = (reason: string) => ({ feeJmd: null, reason });
  if (job.parish && c.parishes.length && !c.parishes.includes(job.parish)) return no(`${c.companyName} doesn’t deliver to ${job.parish}`);
  if (job.weightLb != null && c.maxWeightLb && new Decimal(job.weightLb).greaterThan(c.maxWeightLb.toString())) return no(`Over ${c.companyName}’s ${c.maxWeightLb} lb limit`);
  if (job.longestSideIn != null && c.maxLengthIn && new Decimal(job.longestSideIn).greaterThan(c.maxLengthIn.toString())) return no(`Longer than ${c.companyName}’s ${c.maxLengthIn} in limit`);
  const base = new Decimal(c.fixedFeeJmd?.toString() ?? 0);
  switch (c.rateMethod) {
    case 'FIXED':
      return { feeJmd: base.toFixed(2), reason: null };
    case 'WEIGHT': {
      if (job.weightLb == null) return no('Needs the weight');
      const extra = Decimal.max(0, new Decimal(job.weightLb).minus(c.includedWeightLb?.toString() ?? 0));
      return { feeJmd: base.plus(extra.times(c.perLbJmd?.toString() ?? 0)).toFixed(2), reason: null };
    }
    case 'DISTANCE': {
      if (job.distanceKm == null) return no('Needs the distance');
      return { feeJmd: base.plus(new Decimal(job.distanceKm).times(c.perKmJmd?.toString() ?? 0)).toFixed(2), reason: null };
    }
    case 'PARISH': {
      const fees = (c.parishFees ?? {}) as Record<string, number>;
      if (!job.parish) return no('Needs the parish');
      return job.parish in fees ? { feeJmd: new Decimal(fees[job.parish]).toFixed(2), reason: null } : no(`No rate for ${job.parish}`);
    }
    default:
      return no('Quoted by the courier each time');
  }
}

/** The courier's tracking link for a number, from its pattern; null without one. */
export const trackingUrlFor = (c: Pick<CourierProvider, 'trackingUrlTemplate'>, trackingNumber: string | null | undefined) =>
  c.trackingUrlTemplate && trackingNumber ? c.trackingUrlTemplate.replaceAll('{tracking}', encodeURIComponent(trackingNumber)) : null;

// ─── Where a pickup is ───────────────────────────────────────────────────

export interface PickupPoint {
  name: string;
  address: string;
  parish: string | null;
  latitude: number | null;
  longitude: number | null;
  contactName: string | null;
  phoneNumber: string | null;
  instructions: string | null;
  openingHours: string | null;
}

export const locationPoint = (l: PickupLocation): PickupPoint => ({
  name: l.name,
  address: [l.addressLine, l.community, l.town].filter(Boolean).join(', '),
  parish: l.parish,
  latitude: l.latitude === null ? null : Number(l.latitude),
  longitude: l.longitude === null ? null : Number(l.longitude),
  contactName: l.contactName,
  phoneNumber: l.phoneNumber,
  instructions: [l.landmark && `Landmark: ${l.landmark}`, l.instructions].filter(Boolean).join(' · ') || null,
  openingHours: l.openingHours,
});

/**
 * The location an order's packages wait at: the one set on the order, else
 * the location of its first item's product, else the business's default
 * location. Null: the business's own address.
 */
export async function suggestedPickupLocation(order: Pick<Order, 'id' | 'shopId' | 'warehouseId'>): Promise<string | null> {
  const item = await prisma.orderItem.findFirst({
    where: { orderId: order.id },
    orderBy: { createdAt: 'asc' },
    select: { shopProduct: { select: { pickupLocationId: true } }, storeListing: { select: { masterProduct: { select: { pickupLocationId: true } } } } },
  });
  const fromProduct = item?.shopProduct?.pickupLocationId ?? item?.storeListing?.masterProduct.pickupLocationId ?? null;
  if (fromProduct) return fromProduct;
  const fallback = await prisma.pickupLocation.findFirst({ where: { ...ownerWhere(orderOwner(order)), isActive: true, isDefault: true }, select: { id: true } });
  return fallback?.id ?? null;
}

// ─── When a pickup happens ────────────────────────────────────────────────

/** A window this far ahead (or more) holds the offer to drivers until it opens. */
export const SCHEDULE_LEAD_MS = 5 * 60 * 1000;

export const pickupScheduleSchema = z
  .object({
    // NOW: offered to drivers straight away. SCHEDULED: when the window opens.
    when: z.enum(['NOW', 'SCHEDULED']).default('NOW'),
    windowStart: z.coerce.date().optional(),
    windowEnd: z.coerce.date().optional(),
    pickupLocationId: z.string().uuid().nullable().optional(),
    contactName: text(120),
    contactPhone: text(30),
    notes: text(500),
  })
  .superRefine((v, ctx) => {
    if (v.when !== 'SCHEDULED') return;
    if (!v.windowStart || !v.windowEnd) return ctx.addIssue({ code: 'custom', path: ['windowStart'], message: 'Choose the pickup date and time window' });
    const now = Date.now();
    if (v.windowStart.getTime() < now - SCHEDULE_LEAD_MS) ctx.addIssue({ code: 'custom', path: ['windowStart'], message: 'The pickup window can’t start in the past' });
    if (v.windowStart.getTime() > now + 14 * 24 * 3600_000) ctx.addIssue({ code: 'custom', path: ['windowStart'], message: 'Schedule pickups up to 14 days ahead' });
    if (v.windowEnd <= v.windowStart) ctx.addIssue({ code: 'custom', path: ['windowEnd'], message: 'The window has to end after it starts' });
    if (v.windowEnd.getTime() - v.windowStart.getTime() > 12 * 3600_000) ctx.addIssue({ code: 'custom', path: ['windowEnd'], message: 'Keep the window to 12 hours or less' });
  });
export type PickupScheduleInput = z.infer<typeof pickupScheduleSchema>;

/** The order fields for a schedule. */
export const scheduleData = (s: PickupScheduleInput) => ({
  pickupWindowStart: s.when === 'SCHEDULED' ? s.windowStart! : null,
  pickupWindowEnd: s.when === 'SCHEDULED' ? s.windowEnd! : null,
  pickupContactName: s.contactName ?? null,
  pickupContactPhone: s.contactPhone ?? null,
  pickupNotes: s.notes ?? null,
});

/** Whether the order waits for its window before drivers are offered it. */
export const waitsForWindow = (o: Pick<Order, 'pickupWindowStart'>, now = Date.now()) => Boolean(o.pickupWindowStart && o.pickupWindowStart.getTime() > now + SCHEDULE_LEAD_MS);

/** The pickup point of an order: its location, or the business's own address. */
export async function pickupPointOf(
  order: Pick<Order, 'pickupLocationId' | 'shopId' | 'warehouseId' | 'pickupContactName' | 'pickupContactPhone' | 'pickupNotes'> & { returnOfOrderId?: string | null },
): Promise<PickupPoint | null> {
  // A return trip (lib/returnTrips.ts) is collected from the customer: the
  // address the original order was delivered to.
  if (order.returnOfOrderId) {
    const original = await prisma.order.findUnique({
      where: { id: order.returnOfOrderId },
      select: { deliveryAddress: true, deliveryParish: true, deliveryLatitude: true, deliveryLongitude: true, customer: { select: { fullName: true, phoneNumber: true } } },
    });
    if (original) {
      return {
        name: `${original.customer.fullName} (return)`,
        address: original.deliveryAddress,
        parish: original.deliveryParish,
        latitude: original.deliveryLatitude === null ? null : Number(original.deliveryLatitude),
        longitude: original.deliveryLongitude === null ? null : Number(original.deliveryLongitude),
        contactName: original.customer.fullName,
        phoneNumber: original.customer.phoneNumber,
        instructions: 'Collect the return from the customer — ask for their return code',
        openingHours: null,
      };
    }
  }
  let point: PickupPoint | null = null;
  if (order.pickupLocationId) {
    const loc = await prisma.pickupLocation.findUnique({ where: { id: order.pickupLocationId } });
    if (loc) point = locationPoint(loc);
  }
  if (!point) {
    const b = order.shopId
      ? await prisma.shop.findUnique({ where: { id: order.shopId }, select: { shopName: true, addressLine: true, pickupAddress: true, parish: true } }).then((s) => s && { name: s.shopName, address: s.pickupAddress || s.addressLine, parish: s.parish, phone: null })
      : await prisma.warehouse.findUnique({ where: { id: order.warehouseId! }, select: { name: true, addressLine: true, parish: true } }).then((w) => w && { name: w.name, address: w.addressLine, parish: w.parish, phone: null });
    if (!b) return null;
    point = { name: b.name, address: b.address, parish: b.parish, latitude: null, longitude: null, contactName: null, phoneNumber: b.phone ?? null, instructions: null, openingHours: null };
  }
  return {
    ...point,
    contactName: order.pickupContactName ?? point.contactName,
    phoneNumber: order.pickupContactPhone ?? point.phoneNumber,
    instructions: [point.instructions, order.pickupNotes].filter(Boolean).join(' · ') || null,
  };
}
