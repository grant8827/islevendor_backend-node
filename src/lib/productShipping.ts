import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { NO_TRAITS, type IsleDashPricing, type PackageTraits } from './isleDashPricing.js';

// A product's shipping details: weight, packaging and packed size, shared by
// warehouse products (MasterProduct) and shop products (ShopProduct).
// Stored in pounds and inches; sellers may type other units, which their
// form converts before sending.
//
//   actual weight     = product weight + packaging weight
//   volumetric weight = length × width × height (inches) ÷ divisor
//   chargeable weight = the greater of the two when the admin has switched
//                       volumetric pricing on, otherwise the actual weight
//
// Volumetric weight only counts when all three dimensions are given.

export const PACKAGE_TYPES = [
  'ENVELOPE',
  'PADDED_ENVELOPE',
  'SMALL_BOX',
  'MEDIUM_BOX',
  'LARGE_BOX',
  'EXTRA_LARGE_BOX',
  'SHIPPING_BAG',
  'CRATE',
  'PALLET',
  'CUSTOM',
] as const;

const pounds = z.number().min(0).max(10_000).nullable();
const inches = z.number().positive().max(1_000).nullable();

/** The shipping fields a product form may send; every one optional, so edits can send just what changed. */
export const productShippingSchema = z.object({
  // Pounds per unit; left out counts as 0.
  weightLb: pounds.optional(),
  packagingWeightLb: pounds.optional(),
  packageLengthIn: inches.optional(),
  packageWidthIn: inches.optional(),
  packageHeightIn: inches.optional(),
  packageType: z.enum(PACKAGE_TYPES).nullable().optional(),
  isFragile: z.boolean().optional(),
  isPerishable: z.boolean().optional(),
  needsRefrigeration: z.boolean().optional(),
  // Where it's collected from, when not the business's default (lib/logistics.ts).
  pickupLocationId: z.string().uuid().nullable().optional(),
});
export type ProductShippingInput = z.infer<typeof productShippingSchema>;

type Num = { toString(): string } | number | null | undefined;

export interface ProductShippingDetails {
  weightLb?: Num;
  packagingWeightLb?: Num;
  packageLengthIn?: Num;
  packageWidthIn?: Num;
  packageHeightIn?: Num;
}

const dec = (v: Num) => (v === null || v === undefined ? null : new Decimal(v.toString()));

export interface UnitWeight {
  /** Product plus packaging, in pounds. */
  actualLb: Decimal;
  /** null when a dimension is missing. */
  volumetricLb: Decimal | null;
  /** What IsleDash prices one unit at. */
  chargeableLb: Decimal;
}

/** One unit's weights under `pricing`'s volumetric settings, to the hundredth of a pound. */
export function unitWeight(product: ProductShippingDetails, pricing: Pick<IsleDashPricing, 'volumetricEnabled' | 'volumetricDivisor'>): UnitWeight {
  const actualLb = (dec(product.weightLb) ?? new Decimal(0)).plus(dec(product.packagingWeightLb) ?? 0).toDecimalPlaces(2);
  const [l, w, h] = [product.packageLengthIn, product.packageWidthIn, product.packageHeightIn].map(dec);
  const volumetricLb = l && w && h ? l.times(w).times(h).dividedBy(pricing.volumetricDivisor).toDecimalPlaces(2) : null;
  const chargeableLb = pricing.volumetricEnabled && volumetricLb ? Decimal.max(actualLb, volumetricLb) : actualLb;
  return { actualLb, volumetricLb, chargeableLb };
}

/** What one line (a product × quantity) brings to a delivery's surcharges (lib/isleDashPricing.ts). */
export function lineTraits(
  product: ProductShippingDetails & { isFragile?: boolean; needsRefrigeration?: boolean },
  pricing: Pick<IsleDashPricing, 'volumetricEnabled' | 'volumetricDivisor'>,
): PackageTraits {
  const sides = [product.packageLengthIn, product.packageWidthIn, product.packageHeightIn].map(dec).filter((d): d is Decimal => d !== null);
  return {
    fragile: Boolean(product.isFragile),
    refrigerated: Boolean(product.needsRefrigeration),
    longestSideIn: sides.length ? Decimal.max(...sides) : null,
    heaviestPackageLb: unitWeight(product, pricing).chargeableLb,
  };
}

/** Every line's traits together: one delivery. */
export function combineTraits(all: PackageTraits[]): PackageTraits {
  return all.reduce<PackageTraits>(
    (acc, t) => ({
      fragile: acc.fragile || t.fragile,
      refrigerated: acc.refrigerated || t.refrigerated,
      longestSideIn: t.longestSideIn === null ? acc.longestSideIn : acc.longestSideIn === null ? t.longestSideIn : Decimal.max(acc.longestSideIn, t.longestSideIn),
      heaviestPackageLb: Decimal.max(acc.heaviestPackageLb, t.heaviestPackageLb),
    }),
    NO_TRAITS,
  );
}
