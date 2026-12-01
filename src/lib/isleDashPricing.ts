import { Decimal } from 'decimal.js';
import type { ShippingRate } from './deliveryOptions.js';
import type { Parish } from './parishes.js';

// IsleDash delivery is priced by distance, at rates an IsleVendor admin sets
// (Admin → Settings → Shipping; stored on PlatformSetting). The same rates
// apply to every seller that offers IsleDash.
//
//   km  = straight-line km from the seller's map pin to the buyer's,
//         plus roadAdjustPercent (roads don't run straight)
//   fee = baseFee + perKm × (km − includedKm, never below 0),
//         kept between minFee and maxFee, rounded to the dollar
//
// That fee is the first item's; each further item from the same seller in
// one checkout costs extraItemPercent of it (lib/deliveryOptions.ts). If
// either side has no map pin, the fee is fallbackFee. Further than maxKm,
// IsleDash isn't offered at all.
//
// Weight: everything one seller sends in the delivery is weighed together,
// each unit at its chargeable weight (lib/productShipping.ts: product plus
// packaging, or its volumetric weight if that's more and volumetric pricing
// is on; products with no weight count as 0). Each pound over includedWeight adds
// perPound to the fee, after the min/max. When perPound is set it replaces
// the extra-item charge, so a heavy order isn't charged twice. Heavier than
// maxWeight, IsleDash isn't offered.
//
// Parish zones (lib/isleDashZones.ts): a fixed fee set between the seller's
// parish and the buyer's replaces the distance fee (and the distance limit,
// so islandwide trips can be priced flat). A parish IsleDash doesn't serve
// isn't offered at all.
//
// Surcharges are added once per delivery, not per item: fragile,
// refrigerated, oversized (any package's longest side over the limit), heavy
// (any one package over the limit), and rural (the buyer's parish is marked
// rural). Then fuel adds fuelSurchargePercent of the first item's fee plus
// those surcharges. Every amount is rounded to the dollar.

export interface IsleDashPricing {
  baseFeeJmd: Decimal;
  includedKm: Decimal;
  perKmJmd: Decimal;
  minFeeJmd: Decimal;
  /** null: no cap. */
  maxFeeJmd: Decimal | null;
  /** null: no limit. */
  maxKm: Decimal | null;
  extraItemPercent: number;
  fallbackFeeJmd: Decimal;
  roadAdjustPercent: number;
  includedWeightLb: Decimal;
  perPoundJmd: Decimal;
  /** null: no limit. */
  maxWeightLb: Decimal | null;
  /** Whether a bulky, light package is charged by its size (lib/productShipping.ts). */
  volumetricEnabled: boolean;
  /** Cubic inches per volumetric pound. */
  volumetricDivisor: Decimal;
  /** The driver's share of each IsleDash fee, 0–100; IsleVendor keeps the rest. */
  driverSharePercent: number;
  fragileSurchargeJmd: Decimal;
  refrigerationSurchargeJmd: Decimal;
  oversizedSurchargeJmd: Decimal;
  /** null: no oversized surcharge. */
  oversizedSideIn: Decimal | null;
  heavySurchargeJmd: Decimal;
  /** null: no heavy-package surcharge. */
  heavyPackageLb: Decimal | null;
  ruralSurchargeJmd: Decimal;
  fuelSurchargePercent: Decimal;
  /** IsleDash Express: offered when on and a fitting driver is nearby (orders.routes.ts); this much more per delivery. */
  expressEnabled: boolean;
  expressSurchargeJmd: Decimal;
  zones: IsleDashZones;
}

/** The admin's parish settings: rural and unserved parishes, and fixed parish-to-parish fees. */
export interface IsleDashZones {
  rural: Set<Parish>;
  unserved: Set<Parish>;
  /** Keyed by zoneRateKey. */
  rates: Map<string, Decimal>;
}

export const NO_ZONES: IsleDashZones = { rural: new Set(), unserved: new Set(), rates: new Map() };

/** The key of the fixed fee between two parishes, the same either way round. */
export const zoneRateKey = (a: Parish, b: Parish) => (a <= b ? `${a}|${b}` : `${b}|${a}`);

/** What's in a delivery that can bring a surcharge, from every package in it. */
export interface PackageTraits {
  fragile: boolean;
  refrigerated: boolean;
  /** The longest side of any one package; null when none has dimensions. */
  longestSideIn: Decimal | null;
  /** The heaviest single package's chargeable weight. */
  heaviestPackageLb: Decimal;
}

export const NO_TRAITS: PackageTraits = { fragile: false, refrigerated: false, longestSideIn: null, heaviestPackageLb: new Decimal(0) };

/** Where a delivery runs between, by parish; either side null when unknown. */
export interface QuoteRoute {
  fromParish: Parish | null;
  toParish: Parish | null;
}

export interface QuoteCharge {
  key: 'fragile' | 'refrigerated' | 'oversized' | 'heavy' | 'rural' | 'fuel';
  label: string;
  amountJmd: Decimal;
}

/** How the first item's fee was reached. */
export interface QuoteBreakdown {
  /** distance: by km; parish_rate: the fixed fee between two parishes; fallback: a pin is missing. */
  basis: 'distance' | 'parish_rate' | 'fallback';
  baseJmd: Decimal;
  weightJmd: Decimal;
  /** Charged once per delivery, fuel last. */
  charges: QuoteCharge[];
}

export interface MapPin {
  latitude: number;
  longitude: number;
}

export type IsleDashQuote =
  /** distanceKm null: no pin on one side, so charged the fallback fee. */
  | {
      available: true;
      rate: ShippingRate;
      distanceKm: Decimal | null;
      missingPin: 'seller' | 'buyer' | null;
      weightLb: Decimal;
      /** What the weight added to the fee. */
      weightFeeJmd: Decimal;
      breakdown: QuoteBreakdown;
      route: QuoteRoute;
    }
  | { available: false; rate: null; distanceKm: Decimal | null; weightLb: Decimal; reason: string; route: QuoteRoute };

const EARTH_RADIUS_KM = 6371.0088;
export const KM_PER_MILE = 1.609344;

/** Straight-line km between two map pins. */
export function straightLineKm(a: MapPin, b: MapPin): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** The km a delivery is priced for — straight line plus the road adjustment — to one decimal place. */
export function deliveryKm(pricing: Pick<IsleDashPricing, 'roadAdjustPercent'>, from: MapPin, to: MapPin): Decimal {
  return new Decimal(straightLineKm(from, to)).times(100 + pricing.roadAdjustPercent).dividedBy(100).toDecimalPlaces(1);
}

/** The first item's fee for a delivery of `km` (already road-adjusted). */
export function distanceFee(pricing: IsleDashPricing, km: Decimal): Decimal {
  const charged = Decimal.max(km.minus(pricing.includedKm), 0);
  let fee = pricing.baseFeeJmd.plus(charged.times(pricing.perKmJmd));
  fee = Decimal.max(fee, pricing.minFeeJmd);
  if (pricing.maxFeeJmd !== null) fee = Decimal.min(fee, pricing.maxFeeJmd);
  return fee.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

/** What `weightLb` pounds add to the fee. */
export function weightFee(pricing: IsleDashPricing, weightLb: Decimal): Decimal {
  const over = Decimal.max(weightLb.minus(pricing.includedWeightLb), 0);
  return over.times(pricing.perPoundJmd).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

/** Whether weight pricing is on — it then replaces the extra-item charge. */
export const chargesByWeight = (pricing: IsleDashPricing) => pricing.perPoundJmd.greaterThan(0);

const lb = (d: Decimal) => d.toDecimalPlaces(1).toString();

const dollars = (d: Decimal) => d.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

/** The surcharges a delivery attracts, before fuel. */
function surcharges(pricing: IsleDashPricing, traits: PackageTraits, route: QuoteRoute): QuoteCharge[] {
  const charges: QuoteCharge[] = [];
  const add = (key: QuoteCharge['key'], label: string, amount: Decimal, applies: boolean) => {
    if (applies && amount.greaterThan(0)) charges.push({ key, label, amountJmd: dollars(amount) });
  };
  add('fragile', 'Fragile handling', pricing.fragileSurchargeJmd, traits.fragile);
  add('refrigerated', 'Refrigerated', pricing.refrigerationSurchargeJmd, traits.refrigerated);
  add('oversized', 'Oversized package', pricing.oversizedSurchargeJmd, pricing.oversizedSideIn !== null && traits.longestSideIn !== null && traits.longestSideIn.greaterThan(pricing.oversizedSideIn));
  add('heavy', 'Heavy package', pricing.heavySurchargeJmd, pricing.heavyPackageLb !== null && traits.heaviestPackageLb.greaterThan(pricing.heavyPackageLb));
  add('rural', 'Rural area', pricing.ruralSurchargeJmd, route.toParish !== null && pricing.zones.rural.has(route.toParish));
  return charges;
}

/**
 * What IsleDash costs from a seller pinned at `from` to a buyer at `to`, for
 * a delivery weighing `weightLb` in all, or why it isn't offered. `route`
 * and `traits` bring in the parish zones and surcharges.
 */
export function isleDashQuote(
  pricing: IsleDashPricing,
  from: MapPin | null,
  to: MapPin | null,
  weightLb: Decimal = new Decimal(0),
  route: QuoteRoute = { fromParish: null, toParish: null },
  traits: PackageTraits = NO_TRAITS,
): IsleDashQuote {
  const km = from && to ? deliveryKm(pricing, from, to) : null;
  const unavailable = (reason: string): IsleDashQuote => ({ available: false, rate: null, distanceKm: km, weightLb, reason, route });

  if (route.toParish && pricing.zones.unserved.has(route.toParish)) {
    return unavailable(`IsleDash doesn't deliver to ${route.toParish} yet`);
  }
  const parishRate = route.fromParish && route.toParish ? (pricing.zones.rates.get(zoneRateKey(route.fromParish, route.toParish)) ?? null) : null;
  if (!parishRate && km && pricing.maxKm !== null && km.greaterThan(pricing.maxKm)) {
    return unavailable(`IsleDash doesn't deliver this far (${km.toFixed(1)} km — the limit is ${pricing.maxKm.toDecimalPlaces(1).toString()} km)`);
  }
  if (pricing.maxWeightLb !== null && weightLb.greaterThan(pricing.maxWeightLb)) {
    return unavailable(`Too heavy for IsleDash (${lb(weightLb)} lb — the limit is ${lb(pricing.maxWeightLb)} lb)`);
  }

  const [basis, base]: [QuoteBreakdown['basis'], Decimal] = parishRate
    ? ['parish_rate', dollars(parishRate)]
    : km
      ? ['distance', distanceFee(pricing, km)]
      : ['fallback', pricing.fallbackFeeJmd];
  const weightJmd = weightFee(pricing, weightLb);
  const charges = surcharges(pricing, traits, route);
  const chargesTotal = charges.reduce((sum, c) => sum.plus(c.amountJmd), new Decimal(0));
  const fuel = dollars(base.plus(weightJmd).plus(chargesTotal).times(pricing.fuelSurchargePercent).dividedBy(100));
  if (fuel.greaterThan(0)) charges.push({ key: 'fuel', label: 'Fuel', amountJmd: fuel });

  return {
    available: true,
    rate: {
      baseFeeJmd: base.plus(weightJmd),
      extraItemPercent: chargesByWeight(pricing) ? 0 : pricing.extraItemPercent,
      perDeliveryJmd: chargesTotal.plus(fuel),
    },
    distanceKm: km,
    missingPin: km ? null : !from ? 'seller' : 'buyer',
    weightLb,
    weightFeeJmd: weightJmd,
    breakdown: { basis, baseJmd: base, weightJmd, charges },
    route,
  };
}

/**
 * How an IsleDash fee the customer paid is shared: the driver's part (paid
 * on delivery) and IsleVendor's commission. Rounded to the cent, with the
 * driver's part rounded down so the two always add up to the fee.
 */
export function splitIsleDashFee(pricing: Pick<IsleDashPricing, 'driverSharePercent'>, fee: Decimal): { driverJmd: Decimal; platformJmd: Decimal } {
  const driverJmd = fee.times(pricing.driverSharePercent).dividedBy(100).toDecimalPlaces(2, Decimal.ROUND_DOWN);
  return { driverJmd, platformJmd: fee.minus(driverJmd) };
}

/** A seller's map pin from its pin columns, or null if it hasn't placed one. */
export function sellerPin(seller: { pinLatitude: { toString(): string } | null; pinLongitude: { toString(): string } | null }): MapPin | null {
  if (seller.pinLatitude === null || seller.pinLongitude === null) return null;
  return { latitude: Number(seller.pinLatitude.toString()), longitude: Number(seller.pinLongitude.toString()) };
}

const toMiles = (km: Decimal) => Number(km.dividedBy(KM_PER_MILE).toDecimalPlaces(2));

/** The pricing as JSON — what the admin console and sellers' Shipping tabs show. */
export function pricingToJson(p: IsleDashPricing) {
  const money = (d: Decimal) => d.toFixed(2);
  return {
    baseFeeJmd: money(p.baseFeeJmd),
    includedKm: Number(p.includedKm),
    perKmJmd: money(p.perKmJmd),
    minFeeJmd: money(p.minFeeJmd),
    maxFeeJmd: p.maxFeeJmd === null ? null : money(p.maxFeeJmd),
    maxKm: p.maxKm === null ? null : Number(p.maxKm),
    extraItemPercent: p.extraItemPercent,
    fallbackFeeJmd: money(p.fallbackFeeJmd),
    roadAdjustPercent: p.roadAdjustPercent,
    includedWeightLb: Number(p.includedWeightLb),
    perPoundJmd: money(p.perPoundJmd),
    maxWeightLb: p.maxWeightLb === null ? null : Number(p.maxWeightLb),
    volumetricEnabled: p.volumetricEnabled,
    volumetricDivisor: Number(p.volumetricDivisor),
    driverSharePercent: p.driverSharePercent,
    fragileSurchargeJmd: money(p.fragileSurchargeJmd),
    refrigerationSurchargeJmd: money(p.refrigerationSurchargeJmd),
    oversizedSurchargeJmd: money(p.oversizedSurchargeJmd),
    oversizedSideIn: p.oversizedSideIn === null ? null : Number(p.oversizedSideIn),
    heavySurchargeJmd: money(p.heavySurchargeJmd),
    heavyPackageLb: p.heavyPackageLb === null ? null : Number(p.heavyPackageLb),
    ruralSurchargeJmd: money(p.ruralSurchargeJmd),
    fuelSurchargePercent: Number(p.fuelSurchargePercent),
    expressEnabled: p.expressEnabled,
    expressSurchargeJmd: money(p.expressSurchargeJmd),
  };
}

/** A quote's breakdown as JSON (order snapshots, previews). */
export function breakdownToJson(b: QuoteBreakdown) {
  return {
    basis: b.basis,
    baseJmd: b.baseJmd.toFixed(2),
    weightJmd: b.weightJmd.toFixed(2),
    charges: b.charges.map((c) => ({ key: c.key, label: c.label, amountJmd: c.amountJmd.toFixed(2) })),
  };
}

/**
 * pricingToJson plus the distance settings in miles, for app versions from
 * before the switch to km (GET /orders/isledash-rate).
 */
export function pricingToJsonWithMiles(p: IsleDashPricing) {
  return {
    ...pricingToJson(p),
    includedMiles: toMiles(p.includedKm),
    perMileJmd: p.perKmJmd.times(KM_PER_MILE).toFixed(2),
    maxMiles: p.maxKm === null ? null : toMiles(p.maxKm),
  };
}
