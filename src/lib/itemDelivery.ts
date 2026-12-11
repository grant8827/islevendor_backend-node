import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { CourierProvider, DeliveryMethod, Prisma } from '@prisma/client';
import { HttpError } from '../middleware/errorHandler.js';
import { prisma } from './prisma.js';
import { courierQuote, type CourierJob } from './logistics.js';
import type { DeliverySettings, ShippingRate } from './deliveryOptions.js';

// Per-item delivery choices, and a business's couriers as checkout options.
//
// A business offers ways to ship (deliveryOptions.ts): IsleDash, its own
// delivery, pickup — and now each courier it has switched on for checkout
// (CourierProvider.offeredAtCheckout). Each item may untick any of them
// (blockedDeliveryMethods / blockedCourierIds), and may say which one its
// free shipping is by (freeShippingOption).
//
// An item may also set its own-delivery fee (ownDeliveryFeeJmd). Set, the
// item can go by the business's own delivery at that fee even when the
// business has no fee of its own; blank, the business's fee applies. Several
// items in one delivery pay the highest of their fees for the first item and
// the business's extra-item percent of it for each further one
// (sellerSettingsFor).
//
// A courier delivery is the business's own delivery done by an outside
// company: the order is SELLER_DELIVERY with courierProviderId set, the fee
// is the business's (it pays the courier itself), and everything after
// checkout — packing, tracking, money — works as for its own delivery.
//
// An option key names one choice at checkout: ISLEDASH, ISLEDASH_EXPRESS,
// SELLER_DELIVERY, PICKUP or COURIER:<id>. It goes out as the quote option's
// `method` and comes back in the checkout's deliveryMethods, so clients that
// treat it as an opaque value keep working.

export const COURIER_PREFIX = 'COURIER:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a customer may send for one business at checkout. */
export const optionKeySchema = z.union([
  z.enum(['ISLEDASH', 'ISLEDASH_EXPRESS', 'SELLER_DELIVERY', 'PICKUP']),
  z.string().regex(new RegExp(`^${COURIER_PREFIX}[0-9a-f-]{36}$`, 'i'), 'Unknown delivery option'),
]);
export type OptionKey = z.infer<typeof optionKeySchema>;

export interface ParsedOption {
  /** What the order records. */
  method: DeliveryMethod;
  express: boolean;
  courierId: string | null;
  /** The key without Express: what item settings and free shipping are about. */
  baseKey: string;
}

export function parseOptionKey(key: string): ParsedOption {
  if (key.startsWith(COURIER_PREFIX)) {
    const courierId = key.slice(COURIER_PREFIX.length);
    if (!UUID.test(courierId)) throw new HttpError(400, 'Unknown delivery option');
    return { method: 'SELLER_DELIVERY', express: false, courierId, baseKey: `${COURIER_PREFIX}${courierId.toLowerCase()}` };
  }
  if (key === 'ISLEDASH_EXPRESS') return { method: 'ISLEDASH', express: true, courierId: null, baseKey: 'ISLEDASH' };
  if (key === 'ISLEDASH' || key === 'SELLER_DELIVERY' || key === 'PICKUP') return { method: key, express: false, courierId: null, baseKey: key };
  throw new HttpError(400, 'Unknown delivery option');
}

/** The per-item columns — select these with a product for checkout. */
export const ITEM_DELIVERY_SELECT = {
  blockedDeliveryMethods: true,
  blockedCourierIds: true,
  freeShippingOption: true,
  ownDeliveryFeeJmd: true,
} as const;

export interface ItemDelivery {
  blockedDeliveryMethods: DeliveryMethod[];
  blockedCourierIds: string[];
  freeShippingOption: string | null;
  /** Absent on older callers: the business's fee. */
  ownDeliveryFeeJmd?: Prisma.Decimal | Decimal | null;
}

type OwnDeliverySettings = Pick<DeliverySettings, 'offersSellerDelivery' | 'sellerDeliveryFeeJmd'>;

/** This item's own-delivery fee: its own, else the business's; null when it can't go that way. */
export function ownDeliveryFee(seller: OwnDeliverySettings, item: ItemDelivery): Decimal | null {
  if (item.blockedDeliveryMethods.includes('SELLER_DELIVERY')) return null;
  if (item.ownDeliveryFeeJmd !== null && item.ownDeliveryFeeJmd !== undefined) return new Decimal(item.ownDeliveryFeeJmd.toString());
  return seller.offersSellerDelivery && seller.sellerDeliveryFeeJmd !== null ? new Decimal(seller.sellerDeliveryFeeJmd.toString()) : null;
}

/**
 * The business's settings as they apply to these items together: its own
 * delivery is offered only if every item can go that way, at the highest of
 * their fees. Everything else is the business's own.
 */
export function sellerSettingsFor<S extends OwnDeliverySettings>(seller: S, items: ItemDelivery[]): S {
  if (!items.length) return seller;
  const fees = items.map((item) => ownDeliveryFee(seller, item));
  if (fees.some((f) => f === null)) return { ...seller, offersSellerDelivery: false, sellerDeliveryFeeJmd: null };
  const highest = Decimal.max(...(fees as Decimal[]));
  return { ...seller, offersSellerDelivery: true, sellerDeliveryFeeJmd: highest as unknown as Prisma.Decimal };
}

/** Whether this item may ship by `key` (Express follows IsleDash). */
export function itemAllows(item: ItemDelivery, key: string): boolean {
  const { method, courierId } = parseOptionKey(key);
  if (courierId) return !item.blockedCourierIds.some((id) => id.toLowerCase() === courierId.toLowerCase());
  return !item.blockedDeliveryMethods.includes(method);
}

/** A courier buyers can choose: switched on for checkout, active, with a price to show. */
export const checkoutCourier = (c: Pick<CourierProvider, 'isActive' | 'offeredAtCheckout' | 'rateMethod'>) => c.isActive && c.offeredAtCheckout && c.rateMethod !== 'CUSTOM';

/** The business's couriers buyers can choose, for the owner (shop or warehouse). */
export const CHECKOUT_COURIER_WHERE = { isActive: true, offeredAtCheckout: true, rateMethod: { not: 'CUSTOM' as const } };

/** A courier's price for one whole delivery (all the business's items), as a rate; null when it can't take it. */
export function courierRate(c: CourierProvider, job: CourierJob): { rate: ShippingRate | null; reason: string | null } {
  const quote = courierQuote(c, job);
  if (quote.feeJmd === null) return { rate: null, reason: quote.reason };
  // One price for the delivery: it's charged on the first item, none on the rest.
  return { rate: { baseFeeJmd: new Decimal(quote.feeJmd), extraItemPercent: 0 }, reason: null };
}

/** What a buyer reads under a courier option. */
export function courierDetail(c: Pick<CourierProvider, 'deliveryTime' | 'instructions'>): string | null {
  return [c.deliveryTime, c.instructions].filter(Boolean).join(' · ') || null;
}

/** Every way this business ships, as keys: what an item's settings choose from. `item` adds its own delivery when it has a fee. */
export function businessOptionKeys(
  seller: Pick<DeliverySettings, 'offersIsleDash' | 'offersSellerDelivery' | 'sellerDeliveryFeeJmd' | 'offersPickup'>,
  couriers: { id: string }[],
  item?: ItemDelivery,
): string[] {
  const ownDelivery = item ? ownDeliveryFee(seller, { ...item, blockedDeliveryMethods: [] }) !== null : seller.offersSellerDelivery && seller.sellerDeliveryFeeJmd !== null;
  return [
    ...(seller.offersIsleDash ? ['ISLEDASH'] : []),
    ...(ownDelivery ? ['SELLER_DELIVERY'] : []),
    ...couriers.map((c) => `${COURIER_PREFIX}${c.id}`),
    ...(seller.offersPickup ? ['PICKUP'] : []),
  ];
}

/** The per-item fields a product form may send. */
export const productDeliverySchema = z.object({
  blockedDeliveryMethods: z.array(z.enum(['ISLEDASH', 'SELLER_DELIVERY', 'PICKUP'])).max(3).optional(),
  blockedCourierIds: z.array(z.string().uuid()).max(100).optional(),
  freeShippingOption: z
    .union([z.enum(['ISLEDASH', 'SELLER_DELIVERY']), z.string().regex(new RegExp(`^${COURIER_PREFIX}[0-9a-f-]{36}$`, 'i'))])
    .nullable()
    .optional(),
  // Blank (null): the business's own-delivery fee.
  ownDeliveryFeeJmd: z.number().min(0).max(100_000).nullable().optional(),
});
type ProductDeliveryInput = z.infer<typeof productDeliverySchema>;

/**
 * The product columns to write from the form's delivery fields, checked
 * against what the business offers: its own couriers only, at least one way
 * left to ship, and a free shipper the item may use. `current` is the saved
 * product on an edit.
 */
export function productDeliveryData(
  input: ProductDeliveryInput & { offersFreeShipping?: boolean },
  current: (ItemDelivery & { offersFreeShipping: boolean }) | null,
  business: { seller: Parameters<typeof businessOptionKeys>[0]; couriers: { id: string }[]; allCourierIds: string[] },
) {
  const untouched =
    input.blockedDeliveryMethods === undefined && input.blockedCourierIds === undefined && input.freeShippingOption === undefined && input.ownDeliveryFeeJmd === undefined;
  const next: ItemDelivery & { ownDeliveryFeeJmd: Decimal | Prisma.Decimal | null } = {
    blockedDeliveryMethods: [...new Set(input.blockedDeliveryMethods ?? current?.blockedDeliveryMethods ?? [])],
    blockedCourierIds: [...new Set((input.blockedCourierIds ?? current?.blockedCourierIds ?? []).map((id) => id.toLowerCase()))],
    freeShippingOption: input.freeShippingOption === undefined ? (current?.freeShippingOption ?? null) : input.freeShippingOption,
    ownDeliveryFeeJmd:
      input.ownDeliveryFeeJmd === undefined ? (current?.ownDeliveryFeeJmd ?? null) : input.ownDeliveryFeeJmd === null ? null : new Decimal(input.ownDeliveryFeeJmd).toDecimalPlaces(2),
  };
  // Not shipping by its own delivery: no fee to keep.
  if (next.blockedDeliveryMethods.includes('SELLER_DELIVERY')) next.ownDeliveryFeeJmd = null;
  if (next.freeShippingOption && /^courier:/i.test(next.freeShippingOption)) {
    next.freeShippingOption = `${COURIER_PREFIX}${next.freeShippingOption.slice(COURIER_PREFIX.length).toLowerCase()}`;
  }
  const offersFree = input.offersFreeShipping ?? current?.offersFreeShipping ?? false;
  if (!offersFree) next.freeShippingOption = null;

  const known = new Set(business.allCourierIds.map((id) => id.toLowerCase()));
  if (next.blockedCourierIds.some((id) => !known.has(id))) throw new HttpError(400, 'That courier isn’t one of yours');

  if (!untouched) {
    const allowed = businessOptionKeys(business.seller, business.couriers, next).filter((key) => itemAllows(next, key));
    if (!allowed.length) throw new HttpError(400, 'Leave at least one way for this item to ship');
    if (next.freeShippingOption && !allowed.includes(next.freeShippingOption)) {
      throw new HttpError(400, 'Free shipping has to be by a way this item ships — choose another, or tick it above');
    }
  }
  if (untouched && input.offersFreeShipping !== false) return {};
  return { ...next, ownDeliveryFeeJmd: next.ownDeliveryFeeJmd === null ? null : next.ownDeliveryFeeJmd.toString() };
}

/**
 * A business's delivery settings and couriers, for checking an item's
 * choices: `couriers` are those buyers can choose; `allCourierIds` every one
 * it has (an item may untick a courier before it's switched on).
 */
export async function businessShippers(owner: { shopId: string } | { warehouseId: string }) {
  const select = { offersIsleDash: true, offersSellerDelivery: true, sellerDeliveryFeeJmd: true, offersPickup: true } as const;
  const [seller, couriers] = await Promise.all([
    'shopId' in owner
      ? prisma.shop.findUniqueOrThrow({ where: { id: owner.shopId }, select })
      : prisma.warehouse.findUniqueOrThrow({ where: { id: owner.warehouseId }, select }),
    prisma.courierProvider.findMany({ where: owner, select: { id: true, isActive: true, offeredAtCheckout: true, rateMethod: true } }),
  ]);
  return { seller, couriers: couriers.filter(checkoutCourier), allCourierIds: couriers.map((c) => c.id) };
}

const jmd = (v: { toString(): string } | number | null | undefined) => `J$${Number(v ?? 0).toLocaleString('en-JM', { maximumFractionDigits: 2 })}`;

/** A courier's rate in words, for the item form (what free shipping by it costs the business). */
export function courierRateSummary(c: CourierProvider): string {
  switch (c.rateMethod) {
    case 'FIXED':
      return `${jmd(c.fixedFeeJmd)} per delivery`;
    case 'WEIGHT':
      return `${jmd(c.fixedFeeJmd)}${c.includedWeightLb ? ` for the first ${Number(c.includedWeightLb)} lb` : ''}, then ${jmd(c.perLbJmd)} a pound`;
    case 'DISTANCE':
      return `${jmd(c.fixedFeeJmd)} plus ${jmd(c.perKmJmd)} a km`;
    case 'PARISH': {
      const fees = Object.values((c.parishFees ?? {}) as Record<string, number>);
      return fees.length ? `By parish, ${jmd(Math.min(...fees))}–${jmd(Math.max(...fees))}` : 'By parish';
    }
    default:
      return 'Quoted each time';
  }
}

/**
 * Every way this business can ship an item, for the item form: what each
 * costs, and the saved couriers buyers can't choose yet.
 */
export async function itemShippers(owner: { shopId: string } | { warehouseId: string }) {
  const select = { offersIsleDash: true, offersSellerDelivery: true, sellerDeliveryFeeJmd: true, sellerDeliveryNote: true, offersPickup: true } as const;
  const [business, couriers] = await Promise.all([
    'shopId' in owner
      ? prisma.shop.findUniqueOrThrow({ where: { id: owner.shopId }, select })
      : prisma.warehouse.findUniqueOrThrow({ where: { id: owner.warehouseId }, select }),
    prisma.courierProvider.findMany({ where: { ...owner, isActive: true }, orderBy: [{ isDefault: 'desc' }, { companyName: 'asc' }] }),
  ]);
  const ownFee = business.offersSellerDelivery && business.sellerDeliveryFeeJmd !== null ? business.sellerDeliveryFeeJmd : null;
  // `available`: false when the business hasn't turned that way on in its Shipping tab (the form shows why).
  // Own delivery is always there: an item can set its own fee (`defaultFeeJmd` is the business's, if any).
  const shippers = [
    business.offersIsleDash
      ? { key: 'ISLEDASH', label: 'IsleDash delivery', price: "IsleVendor's rate, by distance and weight", deliveryTime: null, canBeFree: true, available: true }
      : { key: 'ISLEDASH', label: 'IsleDash delivery', price: 'Turn on IsleDash in your Shipping tab to use it', deliveryTime: null, canBeFree: false, available: false },
    {
      key: 'SELLER_DELIVERY',
      label: 'Your own delivery',
      price: ownFee !== null ? `${jmd(ownFee)} per delivery, unless you set this item's own` : 'Set this item’s delivery cost',
      deliveryTime: business.sellerDeliveryNote,
      canBeFree: true,
      available: true,
      defaultFeeJmd: ownFee === null ? null : ownFee.toString(),
    },
    ...couriers.filter(checkoutCourier).map((c) => ({ key: `${COURIER_PREFIX}${c.id}`, label: c.companyName, price: courierRateSummary(c), deliveryTime: c.deliveryTime, canBeFree: true, available: true })),
    business.offersPickup
      ? { key: 'PICKUP', label: 'Pickup', price: 'Free — the customer collects', deliveryTime: null, canBeFree: false, available: true }
      : { key: 'PICKUP', label: 'Pickup', price: 'Turn on pickup (with where to collect) in your Shipping tab to use it', deliveryTime: null, canBeFree: false, available: false },
  ];
  return {
    shippers,
    // Saved couriers buyers can't choose yet (Logistics: "Show to buyers at checkout").
    notAtCheckout: couriers.filter((c) => !checkoutCourier(c)).map((c) => ({ id: c.id, label: c.companyName, why: c.rateMethod === 'CUSTOM' ? 'quotes each time' : 'not shown to buyers yet' })),
  };
}
