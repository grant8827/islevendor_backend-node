import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { DeliveryMethod } from '@prisma/client';
import { HttpError } from '../middleware/errorHandler.js';
import { PARISHES, type Parish } from './parishes.js';

// Vendor-funded free shipping. A business marks a product "Offer free
// shipping"; when a customer buys it, the delivery fee is still worked out
// in full, but the business pays the product's part of it instead of the
// customer. Free shipping is a change of who pays, never a cheaper delivery:
// an IsleDash driver and IsleVendor get the same fee either way.
//
// Money: the business's part (Order.vendorShippingJmd) comes off what that
// order credits the business at payment (ledger.service.ts). It is never
// credited to the business in the first place, so it can't be withdrawn,
// and the business's balance can't go negative. If an order's earnings
// can't cover it, the checkout is refused (orders.routes.ts), never quietly
// charged to the customer.
//
// Which deliveries qualify is the business's choice, once for all its free
// shipping products (FREE_SHIPPING_SELECT): delivery methods, parishes,
// distance, minimum order, maximum weight, dates, and a cap on what it pays
// per delivery (the customer pays anything above the cap, and is told so).

/** Bump when the acknowledgment's wording changes: businesses must agree again. */
export const FREE_SHIPPING_POLICY_VERSION = '2026-12-01';

export const FREE_SHIPPING_ACKNOWLEDGMENT =
  'You are responsible for the delivery cost of this product. If IsleDash is selected, the calculated shipping charge will be deducted from your vendor earnings. If you use your own shipping provider, you are responsible for arranging and paying for delivery.';

/** A business's free-shipping rules — select these with its delivery settings. */
export const FREE_SHIPPING_SELECT = {
  offersIsleDash: true,
  offersSellerDelivery: true,
  freeShippingMethods: true,
  freeShippingParishes: true,
  freeShippingMaxKm: true,
  freeShippingMinOrderJmd: true,
  freeShippingMaxWeightLb: true,
  freeShippingStartsAt: true,
  freeShippingEndsAt: true,
  freeShippingMaxFundedJmd: true,
} as const;

type Num = { toString(): string } | null;

export interface FreeShippingRules {
  offersIsleDash: boolean;
  offersSellerDelivery: boolean;
  freeShippingMethods: DeliveryMethod[];
  freeShippingParishes: string[];
  freeShippingMaxKm: Num;
  freeShippingMinOrderJmd: Num;
  freeShippingMaxWeightLb: Num;
  freeShippingStartsAt: Date | null;
  freeShippingEndsAt: Date | null;
  freeShippingMaxFundedJmd: Num;
}

const dec = (v: Num) => (v === null ? null : new Decimal(v.toString()));
const jmd = (d: Decimal) => `J$${d.toNumber().toLocaleString('en-JM', { maximumFractionDigits: 2 })}`;
const day = (d: Date) => d.toLocaleDateString('en-JM', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'America/Jamaica' });
const METHOD_LABEL: Record<DeliveryMethod, string> = { ISLEDASH: 'IsleDash delivery', SELLER_DELIVERY: "the seller's own delivery", PICKUP: 'pickup' };

/** Methods the business both offers and makes free. */
export function freeMethods(rules: FreeShippingRules): DeliveryMethod[] {
  return rules.freeShippingMethods.filter((m) => (m === 'ISLEDASH' ? rules.offersIsleDash : m === 'SELLER_DELIVERY' ? rules.offersSellerDelivery : false));
}

/** Whether a product marked free shipping should show the badge right now: in its dates, by a method the business offers. */
export function freeShippingLive(rules: FreeShippingRules, now = new Date()): boolean {
  if (rules.freeShippingStartsAt && now < rules.freeShippingStartsAt) return false;
  if (rules.freeShippingEndsAt && now > rules.freeShippingEndsAt) return false;
  return freeMethods(rules).length > 0;
}

/** An item's own free shipper (lib/itemDelivery.ts) in words. */
const optionLabel = (option: string) =>
  option === 'ISLEDASH' ? METHOD_LABEL.ISLEDASH : option === 'SELLER_DELIVERY' ? METHOD_LABEL.SELLER_DELIVERY : "the seller's courier";

/**
 * The conditions, in words, for the product page and cart: what a customer
 * should know before checkout. `option`: the item's own free shipper, when
 * it names one instead of the business's methods.
 */
export function describeFreeShipping(rules: FreeShippingRules, option: string | null = null): string[] {
  const terms = [`By ${option ? optionLabel(option) : freeMethods(rules).map((m) => METHOD_LABEL[m]).join(' or ')}`];
  const min = dec(rules.freeShippingMinOrderJmd);
  if (min?.greaterThan(0)) terms.push(`On orders from this seller of ${jmd(min)} or more`);
  if (rules.freeShippingParishes.length) terms.push(`To ${rules.freeShippingParishes.join(', ')} only`);
  const km = dec(rules.freeShippingMaxKm);
  if (km) terms.push(`Within ${km.toString()} km of the seller`);
  const lb = dec(rules.freeShippingMaxWeightLb);
  if (lb) terms.push(`Deliveries up to ${lb.toString()} lb`);
  if (rules.freeShippingEndsAt) terms.push(`Until ${day(rules.freeShippingEndsAt)}`);
  const cap = dec(rules.freeShippingMaxFundedJmd);
  if (cap) terms.push(`The seller pays up to ${jmd(cap)} of the delivery; you pay anything above that`);
  return terms;
}

export interface FreeShippingContext {
  method: DeliveryMethod;
  toParish: Parish | null;
  /** Road km from the business; null when unknown (no map pin). */
  distanceKm: Decimal | null;
  /** The business's goods in this checkout. */
  goodsJmd: Decimal;
  /** The whole delivery's chargeable weight. */
  weightLb: Decimal;
  now?: Date;
  /** The items were already matched to this delivery by their own free shipper (lib/itemDelivery.ts). */
  methodChecked?: boolean;
}

/** Why free shipping doesn't apply to this delivery, or null when it does. */
export function freeShippingBlocker(rules: FreeShippingRules, ctx: FreeShippingContext): string | null {
  const now = ctx.now ?? new Date();
  if (ctx.method === 'PICKUP') return 'Pickup is always free';
  if (!ctx.methodChecked && !freeMethods(rules).includes(ctx.method)) return `Free shipping is only by ${freeMethods(rules).map((m) => METHOD_LABEL[m]).join(' or ') || 'no delivery method right now'}`;
  if (rules.freeShippingStartsAt && now < rules.freeShippingStartsAt) return `Free shipping starts ${day(rules.freeShippingStartsAt)}`;
  if (rules.freeShippingEndsAt && now > rules.freeShippingEndsAt) return 'This free shipping offer has ended';
  const min = dec(rules.freeShippingMinOrderJmd);
  if (min && ctx.goodsJmd.lessThan(min)) return `Free shipping is on orders of ${jmd(min)} or more from this seller`;
  if (rules.freeShippingParishes.length && (!ctx.toParish || !rules.freeShippingParishes.includes(ctx.toParish))) {
    return `Free shipping is only to ${rules.freeShippingParishes.join(', ')}`;
  }
  const maxKm = dec(rules.freeShippingMaxKm);
  if (maxKm) {
    if (!ctx.distanceKm) return `Free shipping is within ${maxKm.toString()} km — add a map pin to your address to check`;
    if (ctx.distanceKm.greaterThan(maxKm)) return `Free shipping is within ${maxKm.toString()} km of the seller (this is ${ctx.distanceKm.toFixed(1)} km)`;
  }
  const maxLb = dec(rules.freeShippingMaxWeightLb);
  if (maxLb && ctx.weightLb.greaterThan(maxLb)) return `Free shipping is for deliveries up to ${maxLb.toString()} lb`;
  return null;
}

export interface Funding {
  /** The full delivery fee. */
  feeJmd: Decimal;
  customerJmd: Decimal;
  vendorJmd: Decimal;
  /** The business's cap cut its part short; the customer pays the rest. */
  capped: boolean;
}

/**
 * Who pays a delivery whose free-shipping items qualify: the customer pays
 * what it would cost without them (`paidOnlyFeeJmd`: the delivery of just
 * the items that don't offer free shipping, 0 if there are none), the
 * business the difference, up to its cap.
 */
export function fundDelivery(feeJmd: Decimal, paidOnlyFeeJmd: Decimal, capJmd: Num): Funding {
  let vendorJmd = Decimal.max(feeJmd.minus(paidOnlyFeeJmd), 0);
  const cap = dec(capJmd);
  const capped = cap !== null && vendorJmd.greaterThan(cap);
  if (capped) vendorJmd = cap;
  return { feeJmd, customerJmd: feeJmd.minus(vendorJmd), vendorJmd, capped };
}

/** `total` shared across `weights` in proportion, to the cent, summing exactly to `total`. */
export function allocate(total: Decimal, weights: Decimal[]): Decimal[] {
  const whole = weights.reduce((s, w) => s.plus(w), new Decimal(0));
  if (whole.isZero()) return weights.map((_, i) => (i === weights.length - 1 ? total : new Decimal(0)));
  let left = total;
  return weights.map((w, i) => {
    if (i === weights.length - 1) return left;
    const part = total.times(w).dividedBy(whole).toDecimalPlaces(2, Decimal.ROUND_DOWN);
    left = left.minus(part);
    return part;
  });
}

const parish = z.enum(PARISHES as unknown as [Parish, ...Parish[]]);
const date = z.preprocess((v) => (v === '' ? null : v), z.coerce.date().nullable());
const optionalNumber = (schema: z.ZodNumber) => z.preprocess((v) => (v === '' ? null : v), schema.nullable());

/** What a business submits to change its free-shipping rules. */
export const freeShippingRulesSchema = z
  .object({
    freeShippingMethods: z.array(z.enum(['ISLEDASH', 'SELLER_DELIVERY'])).min(1, 'Choose at least one delivery method').max(2),
    freeShippingParishes: z.array(parish).max(PARISHES.length).default([]),
    freeShippingMaxKm: optionalNumber(z.number().positive().max(1_000)).default(null),
    freeShippingMinOrderJmd: optionalNumber(z.number().min(0).max(10_000_000)).default(null),
    freeShippingMaxWeightLb: optionalNumber(z.number().positive().max(10_000)).default(null),
    freeShippingStartsAt: date.default(null),
    freeShippingEndsAt: date.default(null),
    freeShippingMaxFundedJmd: optionalNumber(z.number().positive().max(1_000_000)).default(null),
  })
  .refine((v) => !v.freeShippingStartsAt || !v.freeShippingEndsAt || v.freeShippingEndsAt > v.freeShippingStartsAt, {
    message: 'The end date must be after the start date',
    path: ['freeShippingEndsAt'],
  })
  .transform((v) => ({ ...v, freeShippingMethods: [...new Set(v.freeShippingMethods)], freeShippingParishes: [...new Set(v.freeShippingParishes)] }));

/** The free-shipping fields a product form may send. */
export const productFreeShippingSchema = z.object({
  offersFreeShipping: z.boolean().optional(),
  // Ticked on the form after reading FREE_SHIPPING_ACKNOWLEDGMENT, with the
  // version the form showed.
  freeShippingAcknowledged: z.boolean().optional(),
  freeShippingPolicyVersion: z.string().max(40).optional(),
});
type ProductFreeShippingInput = z.infer<typeof productFreeShippingSchema>;

/**
 * The product columns to write for a create or edit, from the form's
 * free-shipping fields. Turning free shipping on needs the acknowledgment of
 * the current policy, unless the product already has it; turning it off
 * keeps the last acknowledgment on record. `enabled` says whether this call
 * turned it on, for the audit log.
 */
export function freeShippingProductData(
  input: ProductFreeShippingInput,
  existing: { offersFreeShipping: boolean; freeShippingPolicyVersion: string | null } | null,
  userId: string,
) {
  if (input.offersFreeShipping === undefined) return { data: {}, enabled: false };
  if (!input.offersFreeShipping) return { data: { offersFreeShipping: false }, enabled: false };
  if (existing?.offersFreeShipping && existing.freeShippingPolicyVersion === FREE_SHIPPING_POLICY_VERSION) {
    return { data: { offersFreeShipping: true }, enabled: false };
  }
  if (!input.freeShippingAcknowledged || input.freeShippingPolicyVersion !== FREE_SHIPPING_POLICY_VERSION) {
    throw new HttpError(400, 'Read and accept the free shipping terms before offering free shipping on this product');
  }
  return {
    data: {
      offersFreeShipping: true,
      freeShippingAcknowledgedAt: new Date(),
      freeShippingAcknowledgedBy: userId,
      freeShippingPolicyVersion: FREE_SHIPPING_POLICY_VERSION,
    },
    enabled: true,
  };
}

/** For the forms: the wording to show and the version to send back. */
export function freeShippingPolicyJson() {
  return { version: FREE_SHIPPING_POLICY_VERSION, acknowledgment: FREE_SHIPPING_ACKNOWLEDGMENT };
}

/** A business's rules as JSON for its dashboard. */
export function freeShippingRulesToJson(r: Omit<FreeShippingRules, 'offersIsleDash' | 'offersSellerDelivery'>) {
  const n = (v: Num) => (v === null ? null : v.toString());
  return {
    freeShippingMethods: r.freeShippingMethods,
    freeShippingParishes: r.freeShippingParishes,
    freeShippingMaxKm: n(r.freeShippingMaxKm),
    freeShippingMinOrderJmd: n(r.freeShippingMinOrderJmd),
    freeShippingMaxWeightLb: n(r.freeShippingMaxWeightLb),
    freeShippingStartsAt: r.freeShippingStartsAt?.toISOString() ?? null,
    freeShippingEndsAt: r.freeShippingEndsAt?.toISOString() ?? null,
    freeShippingMaxFundedJmd: n(r.freeShippingMaxFundedJmd),
  };
}

/** Thrown when an order's earnings can't cover the business's part of its delivery. */
export class FreeShippingUnfundedError extends HttpError {
  constructor(
    readonly seller: { kind: 'shop' | 'warehouse'; id: string; name: string },
    readonly detail: { vendorJmd: string; proceedsJmd: string; products: string[] },
  ) {
    super(409, `${seller.name} can't cover free delivery on this order right now. Choose another delivery option, or remove the free-shipping item.`);
  }
}

/**
 * The Free Shipping badge for a listing: its terms when the product offers
 * free shipping and its business's offer is live, otherwise null. `rules`
 * may be missing where a listing was loaded without them.
 */
export function freeShippingBadge(product: { offersFreeShipping?: boolean; freeShippingOption?: string | null }, rules: Partial<FreeShippingRules> | undefined) {
  if (!product.offersFreeShipping || !rules || rules.freeShippingMethods === undefined) return null;
  const r = rules as FreeShippingRules;
  const option = product.freeShippingOption ?? null;
  // An item with its own free shipper needs only the dates to be live.
  const live = option ? freeShippingLive({ ...r, offersIsleDash: true, freeShippingMethods: ['ISLEDASH'] }) : freeShippingLive(r);
  return live ? { terms: describeFreeShipping(r, option) } : null;
}
