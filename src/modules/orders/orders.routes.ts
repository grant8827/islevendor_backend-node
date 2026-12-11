import { randomUUID } from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { Decimal } from 'decimal.js';
import { Prisma, UserRole, type DeliveryMethod } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { computeAffiliatePricing } from '../../lib/pricing.js';
import { logTrackingEvent } from '../../lib/tracking.js';
import { assertOrderAccess, toOrderDto } from '../../lib/orderAccess.js';
import { APPROVED_SELLER } from '../../lib/eligibility.js';
import {
  DELIVERY_SETTINGS_SELECT,
  deliveryOptionsFor,
  isleDashQuoteFor,
  isleDashUnavailableReason,
  perItemFees,
  pickupLocationOf,
  rateFor,
  requireRate,
  shippingTotal,
  type DeliverySettings,
  type DeliveryOption,
  type ShippingRate,
} from '../../lib/deliveryOptions.js';
import {
  FREE_SHIPPING_SELECT,
  FreeShippingUnfundedError,
  allocate,
  describeFreeShipping,
  freeMethods,
  freeShippingBlocker,
  fundDelivery,
  type FreeShippingRules,
  type Funding,
} from '../../lib/freeShipping.js';
import { getSocketServer } from '../../lib/socket.js';
import { recordAuditEvent } from '../../lib/audit.js';
import type { MapPin } from '../../lib/isleDashPricing.js';
import { driversForJob } from '../../lib/driverMatching.js';
import type { PackageNeeds } from '../../lib/vehicleCapacity.js';
import { ORDER_LIVE_INCLUDE, liveTracking } from '../../lib/liveTracking.js';
import { effectiveFeeStructure, getIsleDashPricing, platformCommissionRate } from '../../lib/platformSettings.js';
import { breakdownToJson, pricingToJson, pricingToJsonWithMiles, splitIsleDashFee, type IsleDashPricing, type IsleDashQuote, type PackageTraits } from '../../lib/isleDashPricing.js';
import { combineTraits, lineTraits, unitWeight, type ProductShippingDetails } from '../../lib/productShipping.js';
import { PARISHES, canonicalParish, nearestParish, type Parish } from '../../lib/parishes.js';
import { CARD_FEE_PAID_BY, startCheckoutPayment } from '../payments/payments.service.js';
import { requestOrigin } from '../payments/payments.routes.js';
import { formatAddress, mapPinSchema } from '../../lib/customerAddress.js';
import { customerCodeView } from '../../lib/deliveryCode.js';
import { returnWindowEnd } from '../settlement/settlement.routes.js';
import { ITEMS_IN_ORDER, summarizeItems, toItemView } from '../../lib/orderItems.js';
import {
  CHECKOUT_COURIER_WHERE,
  COURIER_PREFIX,
  courierDetail,
  courierRate,
  itemAllows,
  sellerSettingsFor,
  optionKeySchema,
  parseOptionKey,
  type ItemDelivery,
} from '../../lib/itemDelivery.js';
import type { CourierProvider } from '@prisma/client';

export const ordersRouter = Router();

// What a customer may choose (lib/itemDelivery.ts). ISLEDASH_EXPRESS is
// IsleDash with the express surcharge, when it's offered (see
// expressAvailable); the order is an ISLEDASH order with isExpress set.
// COURIER:<id> is one of the business's couriers; the order is a
// SELLER_DELIVERY order with courierProviderId set.
const deliveryMethodSchema = optionKeySchema;

const lineSchema = z.object({
  // AFFILIATE: sellerId = ResellerStore.id, productId = MasterProduct.id (via that store's listing).
  // STORE: sellerId = Shop.id, productId = ShopProduct.id (the shop's own item, no listing indirection).
  kind: z.enum(['AFFILIATE', 'STORE']).default('AFFILIATE'),
  storeId: z.string().uuid(),
  masterProductId: z.string().uuid(),
  quantity: z.number().int().positive().max(999),
});
type Line = z.infer<typeof lineSchema>;
type Db = Prisma.TransactionClient | typeof prisma;

// Only from businesses IsleVendor has approved — the same rule the
// marketplace uses to decide what to show (see lib/eligibility.ts).
function findAffiliateListing(db: Db, line: Line) {
  return db.storeListing.findFirst({
    where: {
      storeId: line.storeId,
      masterProductId: line.masterProductId,
      isActive: true,
      store: APPROVED_SELLER,
      masterProduct: { isActive: true, warehouse: APPROVED_SELLER },
    },
    include: {
      masterProduct: { include: { warehouse: { select: { id: true, name: true, resellerCommissionPercent: true, ...DELIVERY_SETTINGS_SELECT, ...FREE_SHIPPING_SELECT } } } },
      store: { select: { storeName: true, houseWarehouseId: true } },
    },
  });
}

function findShopProduct(db: Db, line: Line) {
  return db.shopProduct.findFirst({
    where: { id: line.masterProductId, shopId: line.storeId, isActive: true, shop: APPROVED_SELLER },
    include: { shop: { select: { id: true, shopName: true, pickupAddress: true, ...DELIVERY_SETTINGS_SELECT, ...FREE_SHIPPING_SELECT } } },
  });
}

/**
 * One cart line, looked up and priced: what the customer pays for the goods,
 * how that splits between warehouse/reseller/shop/platform, and — as
 * `sellerKey` — which business packs and ships it. That's the shop for a
 * shop item, and the warehouse behind a reseller's listing, whose delivery
 * options therefore apply.
 */
interface ResolvedLine {
  line: Line;
  sellerKey: string;
  /**
   * Which order this line belongs in: everything from one shop, or — since
   * a reseller is paid separately from the warehouse that ships for it —
   * everything from one reseller's store that one warehouse ships.
   */
  orderKey: string;
  title: string;
  imageUrl: string | null;
  sellerName: string;
  seller: DeliverySettings & FreeShippingRules;
  /** The business that packs and ships it — and pays its delivery when it's free. */
  shipper: { kind: 'shop' | 'warehouse'; id: string; name: string };
  /** The product offers free shipping (lib/freeShipping.ts). */
  freeShipping: boolean;
  /** The ways this item may not ship, and its free shipper (lib/itemDelivery.ts). */
  delivery: ItemDelivery;
  /** What this line credits the shipper at payment, before any free-shipping deduction (ledger.service.ts). */
  vendorProceedsJmd: Decimal;
  stockQuantity: number;
  /** The whole line's chargeable weight (unit × quantity, lib/productShipping.ts); products with none count as 0. */
  weightLb: Decimal;
  /** What the line brings to IsleDash surcharges. */
  traits: PackageTraits;
  stock: { table: 'master_products' | 'shop_products'; id: string };
  goodsTotalJmd: Decimal;
  wholesaleTotalJmd: Decimal;
  resellerMarginJmd: Decimal;
  platformCommissionJmd: Decimal;
  orderFields: { resellerStoreId: string; warehouseId: string } | { shopId: string };
  itemFields: { storeListingId: string } | { shopProductId: string };
}

type VolumetricSettings = Pick<IsleDashPricing, 'volumetricEnabled' | 'volumetricDivisor'>;

const lineWeight = (product: ProductShippingDetails, quantity: number, pricing: VolumetricSettings) =>
  unitWeight(product, pricing).chargeableLb.times(quantity);

async function resolveLine(db: Db, line: Line, pricing: VolumetricSettings): Promise<ResolvedLine | null> {
  if (line.kind === 'STORE') {
    const product = await findShopProduct(db, line);
    if (!product) return null;
    // No wholesale/margin split for a shop's own stock — it keeps the full
    // item price (via resellerMarginJmd, reused as "seller's take" — see the
    // Order model comment), and the platform's commission is added on top.
    const discountMultiplier = new Decimal(1).minus(new Decimal(product.discountPercent).dividedBy(100));
    const discountedUnitPrice = new Decimal(product.priceJmd.toString()).times(discountMultiplier).toDecimalPlaces(2);
    const itemTotal = discountedUnitPrice.times(line.quantity);
    const platformCommissionJmd = itemTotal.times(platformCommissionRate()).toDecimalPlaces(2);
    return {
      line,
      sellerKey: `shop:${product.shop.id}`,
      orderKey: `shop:${product.shop.id}`,
      title: product.title,
      imageUrl: product.imageUrl,
      sellerName: product.shop.shopName,
      seller: product.shop,
      shipper: { kind: 'shop', id: product.shop.id, name: product.shop.shopName },
      freeShipping: product.offersFreeShipping,
      delivery: product,
      vendorProceedsJmd: itemTotal,
      stockQuantity: product.stockQuantity,
      weightLb: lineWeight(product, line.quantity, pricing),
      traits: lineTraits(product, pricing),
      stock: { table: 'shop_products', id: product.id },
      goodsTotalJmd: itemTotal.plus(platformCommissionJmd),
      wholesaleTotalJmd: new Decimal(0),
      resellerMarginJmd: itemTotal,
      platformCommissionJmd,
      orderFields: { shopId: line.storeId },
      // Which exact item this was — the proof a DELIVERED order later needs
      // to unlock rating it (ratings.routes.ts).
      itemFields: { shopProductId: product.id },
    };
  }

  const listing = await findAffiliateListing(db, line);
  if (!listing) return null;
  const { warehouse } = listing.masterProduct;
  // Priced live off the warehouse's current wholesale price/discount and
  // reseller commission %, not the informational snapshot on the
  // StoreListing — see lib/pricing.ts and commerce.routes.ts's
  // normalizeAffiliateListing, which computes the same way so what a
  // customer is shown is always what they're charged.
  const price = computeAffiliatePricing({
    wholesalePriceJmd: listing.masterProduct.wholesalePriceJmd.toString(),
    discountPercent: listing.masterProduct.discountPercent,
    resellerCommissionPercent: warehouse.resellerCommissionPercent,
    quantity: line.quantity,
  });
  return {
    line,
    sellerKey: `warehouse:${warehouse.id}`,
    orderKey: `warehouse:${warehouse.id}:store:${line.storeId}`,
    title: listing.masterProduct.title,
    imageUrl: listing.masterProduct.imageUrl,
    // Customers buy from the reseller; it ships from their supplier.
    sellerName: `${listing.store.storeName} (ships from ${warehouse.parish})`,
    seller: warehouse,
    shipper: { kind: 'warehouse', id: warehouse.id, name: warehouse.name },
    freeShipping: listing.masterProduct.offersFreeShipping,
    delivery: listing.masterProduct,
    // The warehouse is credited the wholesale price, plus the margin when it
    // sells on its own house store (ledger.service.ts).
    vendorProceedsJmd: listing.store.houseWarehouseId ? price.wholesaleTotalJmd.plus(price.resellerMarginJmd) : price.wholesaleTotalJmd,
    stockQuantity: listing.masterProduct.stockQuantity,
    weightLb: lineWeight(listing.masterProduct, line.quantity, pricing),
    traits: lineTraits(listing.masterProduct, pricing),
    stock: { table: 'master_products', id: listing.masterProductId },
    goodsTotalJmd: price.retailTotalJmd,
    wholesaleTotalJmd: price.wholesaleTotalJmd,
    resellerMarginJmd: price.resellerMarginJmd,
    platformCommissionJmd: price.platformCommissionJmd,
    orderFields: { resellerStoreId: line.storeId, warehouseId: warehouse.id },
    itemFields: { storeListingId: listing.id },
  };
}

/** Lines grouped by the business that ships them, in cart order. */
function groupBy(lines: ResolvedLine[], key: (line: ResolvedLine) => string): Map<string, ResolvedLine[]> {
  const groups = new Map<string, ResolvedLine[]>();
  for (const line of lines) groups.set(key(line), [...(groups.get(key(line)) ?? []), line]);
  return groups;
}
const groupBySeller = (lines: ResolvedLine[]) => groupBy(lines, (l) => l.sellerKey);

const sum = (values: Decimal[]) => values.reduce((total, v) => total.plus(v), new Decimal(0));

const unitsOf = (lines: ResolvedLine[]) => lines.reduce((sum, l) => sum + l.line.quantity, 0);

const weightOf = (lines: ResolvedLine[]) => sum(lines.map((l) => l.weightLb));

const traitsOf = (lines: ResolvedLine[]) => combineTraits(lines.map((l) => l.traits));

// The buyer's parish, for IsleDash's parish zones. Most specific first: the
// parish the customer chose at checkout, then the parish nearest their map
// pin (rough near borders; older apps don't send a parish). Null: unknown,
// so no parish rate, rural surcharge or unserved-parish check applies.
const deliveryParishSchema = z.preprocess(
  (v) => (typeof v === 'string' ? (canonicalParish(v) ?? v) : v),
  z.enum(PARISHES as unknown as [Parish, ...Parish[]]).nullish(),
);

function resolveDeliveryParish(chosen: Parish | null | undefined, pin: { latitude: number; longitude: number } | null): Parish | null {
  return chosen ?? (pin ? nearestParish(pin) : null);
}

/**
 * One business's delivery by one method, all its items together: the full
 * fee, who pays it (lib/freeShipping.ts), and each order's part. The fee is
 * shared across orders unit by unit in cart order; the business's free
 * shipping part in proportion to each order's fee.
 */
interface DeliveryPlan {
  feeJmd: Decimal;
  /** Who pays; null when nothing in it ships free. */
  funding: Funding | null;
  /** Why its free-shipping items don't ship free this time (the customer pays the fee). */
  freeReason: string | null;
  orders: { lines: ResolvedLine[]; feeJmd: Decimal; vendorJmd: Decimal; proceedsJmd: Decimal }[];
  /** The first order whose earnings can't cover the business's part. */
  unfunded: { vendorJmd: Decimal; proceedsJmd: Decimal; lines: ResolvedLine[] } | null;
}

/**
 * Whether this line ships free by option `key`: its own free shipper when it
 * names one (lib/itemDelivery.ts), otherwise the business's free-shipping
 * methods — which never include a courier.
 */
function freeBy(line: ResolvedLine, key: string): boolean {
  if (!line.freeShipping) return false;
  const { baseKey, method } = parseOptionKey(key);
  if (line.delivery.freeShippingOption) return line.delivery.freeShippingOption === baseKey;
  return !baseKey.startsWith(COURIER_PREFIX) && freeMethods(line.seller).includes(method);
}

/** Why a free-shipping item doesn't ship free by `key`, when the reason is which shipper. */
function wrongShipperReason(lines: ResolvedLine[], labelOf: (key: string) => string): string | null {
  const named = lines.find((l) => l.freeShipping && l.delivery.freeShippingOption);
  if (named) return `${named.title} ships free only with ${labelOf(named.delivery.freeShippingOption!)}`;
  return null;
}

function planDelivery(
  sellerLines: ResolvedLine[],
  key: string,
  rate: ShippingRate,
  isleDash: IsleDashQuote,
  ctx: { pricing: IsleDashPricing; pin: MapPin | null; toParish: Parish | null; labelOf: (key: string) => string },
): DeliveryPlan {
  const { method, courierId } = parseOptionKey(key);
  const seller = sellerLines[0].seller;
  const unitFees = perItemFees(rate, unitsOf(sellerLines));
  const feeJmd = sum(unitFees);

  let funding: Funding | null = null;
  let freeReason: string | null = null;
  if (method !== 'PICKUP' && feeJmd.greaterThan(0) && sellerLines.some((l) => l.freeShipping)) {
    const free = sellerLines.filter((l) => freeBy(l, key));
    const byOwnShipper = sellerLines.some((l) => l.freeShipping && l.delivery.freeShippingOption);
    freeReason =
      !free.length && byOwnShipper
        ? wrongShipperReason(sellerLines, ctx.labelOf)
        : freeShippingBlocker(seller, {
            method,
            toParish: ctx.toParish,
            distanceKm: isleDash.distanceKm,
            goodsJmd: sum(sellerLines.map((l) => l.goodsTotalJmd)),
            weightLb: weightOf(sellerLines),
            // Lines matched by their own shipper skip the business's method list.
            methodChecked: free.length > 0,
          });
    if (!freeReason && free.length) {
      // The customer pays what the delivery would cost without the free items.
      const paid = sellerLines.filter((l) => !freeBy(l, key));
      let paidRate = rate;
      if (method === 'ISLEDASH' && paid.length) {
        const q = isleDashQuoteFor(seller, ctx.pricing, ctx.pin, weightOf(paid), ctx.toParish, traitsOf(paid));
        if (q.available) paidRate = q.rate;
      }
      // Own delivery: the paid items' own fees (lib/itemDelivery.ts).
      if (method === 'SELLER_DELIVERY' && !courierId && paid.length) {
        paidRate = rateFor(sellerSettingsFor(seller, paid.map((l) => l.delivery)), 'SELLER_DELIVERY', isleDash) ?? rate;
      }
      funding = fundDelivery(feeJmd, paid.length ? shippingTotal(paidRate, unitsOf(paid)) : new Decimal(0), seller.freeShippingMaxFundedJmd);
    }
  }

  const groups = [...groupBy(sellerLines, (l) => l.orderKey).values()];
  const orderFees = groups.map((lines) => sum(unitFees.splice(0, unitsOf(lines))));
  const vendorParts = funding ? allocate(funding.vendorJmd, orderFees) : orderFees.map(() => new Decimal(0));
  const orders = groups.map((lines, i) => ({
    lines,
    feeJmd: orderFees[i],
    vendorJmd: vendorParts[i],
    // A seller delivery's fee is the business's own, so it can always pay its part from it.
    proceedsJmd: sum(lines.map((l) => l.vendorProceedsJmd)).plus(method === 'SELLER_DELIVERY' ? orderFees[i] : 0),
  }));
  const short = orders.find((o) => o.vendorJmd.greaterThan(o.proceedsJmd));
  return { feeJmd, funding, freeReason, orders, unfunded: short ? { vendorJmd: short.vendorJmd, proceedsJmd: short.proceedsJmd, lines: short.lines } : null };
}

/** What this business's delivery asks of a driver's vehicle (lib/vehicleCapacity.ts). */
function needsOf(lines: ResolvedLine[]): PackageNeeds {
  const traits = traitsOf(lines);
  return { weightLb: weightOf(lines), longestSideIn: traits.longestSideIn, refrigerated: traits.refrigerated };
}

/**
 * IsleDash Express is offered when IsleVendor has switched it on and at
 * least one driver who can carry it is online near the business right now —
 * a promise of speed needs someone to keep it.
 */
async function expressAvailable(pricing: IsleDashPricing, lines: ResolvedLine[]): Promise<boolean> {
  if (!pricing.expressEnabled || !lines.length || !lines[0].seller.offersIsleDash) return false;
  const { kind, id } = lines[0].shipper;
  return (await driversForJob(kind === 'shop' ? { shopId: id } : { warehouseId: id }, needsOf(lines), 1)).length > 0;
}

/**
 * The plan with the express surcharge added, once per delivery, on the first
 * order. The customer pays it: free shipping covers standard delivery, not
 * the upgrade.
 */
function withExpress(plan: DeliveryPlan, surcharge: Decimal): DeliveryPlan {
  const [first, ...rest] = plan.orders;
  return {
    ...plan,
    feeJmd: plan.feeJmd.plus(surcharge),
    funding: plan.funding && { ...plan.funding, feeJmd: plan.funding.feeJmd.plus(surcharge), customerJmd: plan.funding.customerJmd.plus(surcharge) },
    orders: [{ ...first, feeJmd: first.feeJmd.plus(surcharge) }, ...rest],
  };
}

/** How one order's delivery fee was paid, kept on the order. */
function fundingSnapshot(plan: DeliveryPlan, order: DeliveryPlan['orders'][number]) {
  const free = order.lines.some((l) => l.freeShipping);
  if (!free && order.vendorJmd.isZero()) return null;
  return {
    feeJmd: order.feeJmd.toFixed(2),
    customerJmd: order.feeJmd.minus(order.vendorJmd).toFixed(2),
    vendorJmd: order.vendorJmd.toFixed(2),
    // The whole delivery from this business, which this order is part of.
    delivery: plan.funding
      ? { feeJmd: plan.funding.feeJmd.toFixed(2), customerJmd: plan.funding.customerJmd.toFixed(2), vendorJmd: plan.funding.vendorJmd.toFixed(2), capped: plan.funding.capped }
      : { feeJmd: plan.feeJmd.toFixed(2), customerJmd: plan.feeJmd.toFixed(2), vendorJmd: '0.00', capped: false },
    freeShippingApplied: plan.funding !== null,
    notAppliedReason: plan.freeReason,
    proceedsJmd: order.proceedsJmd.toFixed(2),
  };
}

/** Everything that went into an IsleDash order's price, kept on the order. */
function isleDashSnapshot(pricing: IsleDashPricing, quote: IsleDashQuote, units: number, sellerFeeJmd: Decimal, orderFeeJmd: Decimal, expressJmd: Decimal | null) {
  if (!quote.available) return null;
  return {
    // The express surcharge in sellerFeeJmd, if the customer chose Express.
    expressJmd: expressJmd?.toFixed(2) ?? null,
    pricing: pricingToJson(pricing),
    route: { fromParish: quote.route.fromParish, toParish: quote.route.toParish },
    distanceKm: quote.distanceKm?.toFixed(1) ?? null,
    weightLb: quote.weightLb.toFixed(2),
    breakdown: breakdownToJson(quote.breakdown),
    // The seller's whole delivery (one fee across its items) and this order's part of it.
    units,
    sellerFeeJmd: sellerFeeJmd.toFixed(2),
    orderFeeJmd: orderFeeJmd.toFixed(2),
  };
}

// Row-lock the product so two concurrent checkouts can't both pass the
// stock check and oversell the last unit.
async function reserveStock(tx: Prisma.TransactionClient, { table, id }: ResolvedLine['stock'], quantity: number) {
  const updated =
    table === 'master_products'
      ? await tx.$executeRaw`UPDATE master_products SET stock_quantity = stock_quantity - ${quantity} WHERE id = ${id}::uuid AND stock_quantity >= ${quantity}`
      : await tx.$executeRaw`UPDATE shop_products SET stock_quantity = stock_quantity - ${quantity} WHERE id = ${id}::uuid AND stock_quantity >= ${quantity}`;
  if (updated === 0) throw new HttpError(409, 'Not enough stock available');
}

const checkoutSchema = z
  .object({
    items: z.array(lineSchema).min(1).max(50),
    // One choice per business shipping something in this cart, keyed by the
    // sellerKey POST /orders/quote returns.
    deliveryMethods: z.record(z.string(), deliveryMethodSchema),
    // Leave both out to deliver to the customer's saved address.
    deliveryAddress: z.string().trim().min(1).max(500).optional(),
    deliveryLocation: mapPinSchema.nullish(),
    // The delivery address's parish, for IsleDash's parish zones.
    deliveryParish: deliveryParishSchema,
  });
type CheckoutInput = z.infer<typeof checkoutSchema>;

/**
 * Places a whole cart, all or nothing, in a single transaction — a failure
 * anywhere (out of stock, a seller no longer approved, an option it doesn't
 * offer) leaves nothing behind.
 *
 * Everything bought from one business ships together as ONE order holding
 * several items: one label, one packing step, one driver trip. (A reseller
 * is paid separately from its warehouse, so items from two resellers that
 * share a warehouse become two orders.)
 *
 * Shipping is charged per business that ships, across all its items: the
 * first item at the full fee, every further unit at that rate's extra-item
 * fee (lib/deliveryOptions.ts). IsleDash's fee depends on the distance from
 * the seller's map pin to the delivery pin (lib/isleDashPricing.ts). Orders
 * sharing one charge carry the same checkoutGroupId.
 */
async function placeCheckout(customerId: string, input: CheckoutInput) {
  // No address given: deliver to the saved one, with its map pin.
  let deliveryAddress = input.deliveryAddress;
  let pin = input.deliveryLocation ?? null;
  let chosenParish = input.deliveryParish ?? null;
  if (!deliveryAddress) {
    const saved = await prisma.customerAddress.findUnique({ where: { userId: customerId } });
    if (saved) {
      deliveryAddress = formatAddress(saved);
      pin = saved.latitude !== null && saved.longitude !== null ? { latitude: Number(saved.latitude), longitude: Number(saved.longitude) } : null;
      chosenParish = canonicalParish(saved.parish);
    }
  }
  const toParish = resolveDeliveryParish(chosenParish, pin);

  return prisma.$transaction(async (tx) => {
    const isleDashPricing = await getIsleDashPricing(tx);
    const resolved: ResolvedLine[] = [];
    for (const line of input.items) {
      const r = await resolveLine(tx, line, isleDashPricing);
      if (!r) throw new HttpError(404, 'An item in your cart is no longer available — refresh your cart');
      resolved.push(r);
    }

    // Take stock in a fixed order (by product) so two checkouts holding the
    // same products can't deadlock each other.
    const byProduct = [...resolved].sort((a, b) => `${a.stock.table}:${a.stock.id}`.localeCompare(`${b.stock.table}:${b.stock.id}`));
    for (const r of byProduct) await reserveStock(tx, r.stock, r.line.quantity);

    const orders = [];
    for (const [sellerKey, sellerLines] of groupBySeller(resolved)) {
      const chosen = input.deliveryMethods[sellerKey];
      if (!chosen) throw new HttpError(400, `Choose how you want to get the items from ${sellerLines[0].sellerName}`);
      const { method, express, courierId } = parseOptionKey(chosen);
      const isleDash = isleDashQuoteFor(sellerLines[0].seller, isleDashPricing, pin, weightOf(sellerLines), toParish, traitsOf(sellerLines));
      // Each item may rule some ways out (lib/itemDelivery.ts).
      const ruledOut = sellerLines.find((l) => !itemAllows(l.delivery, chosen));
      if (ruledOut) throw new HttpError(400, `${ruledOut.title} can't ship that way — choose another delivery option`);
      const couriers = await checkoutCouriers(tx, sellerLines[0].shipper);
      let rate: ShippingRate;
      let courier: CourierProvider | null = null;
      if (courierId) {
        // One of the business's couriers, at its own price for the delivery.
        courier = couriers.find((c) => c.id.toLowerCase() === courierId.toLowerCase()) ?? null;
        if (!courier) throw new HttpError(400, "This seller doesn't offer that courier any more — choose another delivery option");
        const priced = courierRate(courier, courierJob(sellerLines, isleDash, toParish));
        if (!priced.rate) throw new HttpError(400, `${priced.reason ?? `${courier.companyName} can't take this delivery`} — choose another delivery option`);
        rate = priced.rate;
      } else {
        // Own delivery at the items' fees (lib/itemDelivery.ts).
        rate = requireRate(sellerSettingsFor(sellerLines[0].seller, sellerLines.map((l) => l.delivery)), method, isleDash);
      }
      if (method !== 'PICKUP' && !deliveryAddress) throw new HttpError(400, 'Enter a delivery address');

      // This seller's shipping, unit by unit in cart order, then summed per
      // order, and who pays it (free shipping: lib/freeShipping.ts).
      let plan = planDelivery(sellerLines, chosen, rate, isleDash, { pricing: isleDashPricing, pin, toParish, labelOf: shipperLabel(couriers) });
      if (express) {
        if (!(await expressAvailable(isleDashPricing, sellerLines))) {
          throw new HttpError(409, `IsleDash Express isn't available from ${sellerLines[0].sellerName} right now — choose standard IsleDash delivery`);
        }
        plan = withExpress(plan, isleDashPricing.expressSurchargeJmd);
      }
      if (plan.unfunded) {
        // Never quietly charged to the customer instead: the checkout stops,
        // and the business is told (see notifyUnfundedFreeShipping).
        throw new FreeShippingUnfundedError(sellerLines[0].shipper, {
          vendorJmd: plan.unfunded.vendorJmd.toFixed(2),
          proceedsJmd: plan.unfunded.proceedsJmd.toFixed(2),
          products: plan.unfunded.lines.filter((l) => l.freeShipping).map((l) => l.title),
        });
      }
      const sellerFee = plan.feeJmd;
      const checkoutGroupId = randomUUID();

      for (const planned of plan.orders) {
        const { lines, feeJmd: fee, vendorJmd } = planned;
        // An IsleDash fee is shared between the driver and IsleVendor at the
        // admin's current split; the order keeps both parts. The full fee,
        // whoever pays it: free shipping never cuts the driver's pay.
        const isleDashSplit = method === 'ISLEDASH' ? splitIsleDashFee(isleDashPricing, fee) : null;
        const driverFee = isleDashSplit?.driverJmd ?? new Decimal(0);
        const sellerDeliveryFee = method === 'SELLER_DELIVERY' ? fee : new Decimal(0);
        const goodsTotal = sum(lines.map((l) => l.goodsTotalJmd));

        const order = await tx.order.create({
          data: {
            customerId,
            ...lines[0].orderFields,
            // The first item and total units, for clients that still show one
            // product per order (see the Order model).
            ...lines[0].itemFields,
            quantity: unitsOf(lines),
            // The customer pays the fee less the business's free-shipping part.
            totalPaidJmd: goodsTotal.plus(fee).minus(vendorJmd).toFixed(2),
            wholesaleTotalJmd: sum(lines.map((l) => l.wholesaleTotalJmd)).toFixed(2),
            resellerMarginJmd: sum(lines.map((l) => l.resellerMarginJmd)).toFixed(2),
            driverFeeJmd: driverFee.toFixed(2),
            isleDashCommissionJmd: (isleDashSplit?.platformJmd ?? new Decimal(0)).toFixed(2),
            sellerDeliveryFeeJmd: sellerDeliveryFee.toFixed(2),
            vendorShippingJmd: vendorJmd.toFixed(2),
            shippingFunding: fundingSnapshot(plan, planned) ?? Prisma.DbNull,
            platformCommissionJmd: sum(lines.map((l) => l.platformCommissionJmd)).toFixed(2),
            deliveryMethod: method,
            // The courier the customer chose; the business books it (lib/itemDelivery.ts).
            courierProviderId: courier?.id ?? null,
            courierName: courier?.companyName ?? null,
            // A pickup records where to collect, so every seller view and
            // label shows it.
            deliveryAddress: method === 'PICKUP' ? `Customer pickup: ${pickupLocationOf(lines[0].seller)}` : deliveryAddress!,
            // Where the driver goes; not needed when the customer collects.
            deliveryLatitude: method === 'PICKUP' || !pin ? null : pin.latitude.toFixed(6),
            deliveryLongitude: method === 'PICKUP' || !pin ? null : pin.longitude.toFixed(6),
            // Kept for IsleDash's price, and for the courier's (dispatch courier-quotes).
            deliveryDistanceKm: (method === 'ISLEDASH' || courier) && isleDash.distanceKm ? isleDash.distanceKm.toFixed(2) : null,
            deliveryWeightLb: method === 'ISLEDASH' || courier ? weightOf(lines).toFixed(2) : null,
            deliveryParish: method === 'PICKUP' ? null : toParish,
            isleDashQuote:
              method === 'ISLEDASH'
                ? (isleDashSnapshot(isleDashPricing, isleDash, unitsOf(sellerLines), sellerFee, fee, express ? isleDashPricing.expressSurchargeJmd : null) ?? Prisma.DbNull)
                : Prisma.DbNull,
            isExpress: express,
            // What a driver's vehicle must handle (lib/vehicleCapacity.ts).
            packageLongestSideIn: method === 'ISLEDASH' ? (traitsOf(lines).longestSideIn?.toFixed(2) ?? null) : null,
            needsRefrigeration: method === 'ISLEDASH' && traitsOf(lines).refrigerated,
            checkoutGroupId,
            items: {
              create: lines.map((l) => ({
                ...l.itemFields,
                title: l.title,
                imageUrl: l.imageUrl,
                quantity: l.line.quantity,
                freeShipping: l.freeShipping,
                goodsTotalJmd: l.goodsTotalJmd.toFixed(2),
                wholesaleTotalJmd: l.wholesaleTotalJmd.toFixed(2),
                resellerMarginJmd: l.resellerMarginJmd.toFixed(2),
                platformCommissionJmd: l.platformCommissionJmd.toFixed(2),
              })),
            },
            // status defaults to AWAITING_PAYMENT — flips to PACKING only once
            // the WiPay webhook confirms payment (see ledger.service.ts).
          },
          include: { items: true },
        });
        await logTrackingEvent(tx, order.id, 'AWAITING_PAYMENT', { note: 'Order placed — awaiting payment' });
        orders.push(order);
      }
    }
    return orders;
  });
}

// IsleVendor's current IsleDash pricing — shown to sellers on their
// Shipping tab so they know what customers pay when they pick IsleDash.
// baseFeeJmd and extraItemPercent come first for older app versions.
ordersRouter.get('/isledash-rate', async (_req, res, next) => {
  try {
    res.json(pricingToJsonWithMiles(await getIsleDashPricing()));
  } catch (err) {
    next(err);
  }
});

/**
 * Starts the WiPay payment for just-placed orders, or explains why it
 * couldn't — payments switched off, or WiPay unreachable. Never throws: the
 * orders are already saved and payable later from the customer's account.
 */
async function paymentFor(req: Request, orderIds: string[]) {
  try {
    const payment = await startCheckoutPayment(req.user!.sub, orderIds, requestOrigin(req));
    return { id: payment.id, status: payment.status, checkoutUrl: payment.checkoutUrl, message: payment.message };
  } catch (err) {
    return { id: null, status: 'NOT_STARTED' as const, checkoutUrl: null, message: err instanceof HttpError ? err.message : 'Payment couldn’t be started' };
  }
}

const quoteSchema = z.object({
  items: z.array(lineSchema).min(1).max(50),
  // Where it's going, to price IsleDash by distance — the same pin checkout
  // will send. Left out: IsleDash is quoted at the fallback fee.
  deliveryLocation: mapPinSchema.nullish(),
  deliveryParish: deliveryParishSchema,
});

// The cart's view of itself, priced by the server: what each line costs
// today, whether it's still in stock, and — per business shipping something
// — the delivery options it offers, each priced for all of that business's
// items together. Customers choose one option per seller, then check out.
// Public, like the marketplace — a guest can build a cart.
/** A business's couriers buyers can choose (lib/itemDelivery.ts). */
function checkoutCouriers(db: Db, shipper: ResolvedLine['shipper']) {
  return db.courierProvider.findMany({
    where: { ...(shipper.kind === 'shop' ? { shopId: shipper.id } : { warehouseId: shipper.id }), ...CHECKOUT_COURIER_WHERE },
    orderBy: [{ isDefault: 'desc' }, { companyName: 'asc' }],
  });
}

/** A shipper's name in a sentence ("X ships free only with …"). */
const shipperLabel = (couriers: Pick<CourierProvider, 'id' | 'companyName'>[]) => (key: string) => {
  if (key === 'ISLEDASH') return 'IsleDash delivery';
  if (key === 'SELLER_DELIVERY') return "the seller's own delivery";
  const id = key.slice(COURIER_PREFIX.length).toLowerCase();
  return couriers.find((c) => c.id.toLowerCase() === id)?.companyName ?? 'a courier';
};

/** What a courier needs to price one business's delivery. */
const courierJob = (lines: ResolvedLine[], isleDash: IsleDashQuote, toParish: Parish | null) => ({
  weightLb: weightOf(lines).toNumber(),
  distanceKm: isleDash.distanceKm?.toNumber() ?? null,
  parish: toParish,
  longestSideIn: traitsOf(lines).longestSideIn?.toNumber() ?? null,
});

type QuoteOption = Omit<DeliveryOption, 'method'> & { method: string };

/** A courier as a checkout option, before who-pays is worked out. */
function courierOption(c: CourierProvider, key: string, rate: ShippingRate): QuoteOption {
  return {
    method: key,
    label: c.companyName,
    feeJmd: shippingTotal(rate, 1).toFixed(2),
    firstItemFeeJmd: rate.baseFeeJmd.toFixed(2),
    extraItemFeeJmd: '0.00',
    detail: courierDetail(c),
    needsAddress: true,
    distanceKm: null,
    distanceMiles: null,
    weightLb: null,
    charges: [],
    parishRate: false,
  };
}

ordersRouter.post('/quote', async (req, res, next) => {
  try {
    const { items, deliveryLocation, deliveryParish } = quoteSchema.parse(req.body);
    const toParish = resolveDeliveryParish(deliveryParish, deliveryLocation ?? null);
    const isleDashPricing = await getIsleDashPricing();
    const resolved = await Promise.all(items.map((line) => resolveLine(prisma, line, isleDashPricing)));

    const lines = items.map((line, i) => {
      const r = resolved[i];
      if (!r) return { ...line, available: false as const, reason: 'No longer available' };
      if (r.stockQuantity < line.quantity) return { ...line, available: false as const, reason: `Only ${r.stockQuantity} left`, sellerKey: r.sellerKey };
      return {
        ...line,
        available: true as const,
        sellerKey: r.sellerKey,
        goodsTotalJmd: r.goodsTotalJmd.toFixed(2),
        serviceFeeJmd: line.kind === 'STORE' ? r.platformCommissionJmd.toFixed(2) : '0.00',
        freeShipping: r.freeShipping,
      };
    });

    const available = resolved.filter((r, i): r is ResolvedLine => r !== null && lines[i].available);
    const sellers = await Promise.all([...groupBySeller(resolved.filter((r): r is ResolvedLine => r !== null))].map(async ([key, group]) => {
      const sellerAvailable = available.filter((r) => r.sellerKey === key);
      const units = unitsOf(sellerAvailable);
      // Own delivery as these items allow it, at their fees (lib/itemDelivery.ts).
      const seller = sellerSettingsFor(group[0].seller, sellerAvailable.map((l) => l.delivery));
      const isleDash = isleDashQuoteFor(seller, isleDashPricing, deliveryLocation ?? null, weightOf(sellerAvailable), toParish, traitsOf(sellerAvailable));
      const couriers = await checkoutCouriers(prisma, group[0].shipper);
      const hasFree = sellerAvailable.some((l) => l.freeShipping);
      const ctx = { pricing: isleDashPricing, pin: deliveryLocation ?? null, toParish, labelOf: shipperLabel(couriers) };
      // Only ways every one of this business's items may ship (lib/itemDelivery.ts).
      const allowed = (optionKey: string) => sellerAvailable.every((l) => itemAllows(l.delivery, optionKey));
      const decorate = (option: QuoteOption, plan: DeliveryPlan) => ({
        ...option,
        // feeJmd becomes what the customer pays; fullFeeJmd is the delivery's real cost.
        feeJmd: (plan.funding?.customerJmd ?? plan.feeJmd).toFixed(2),
        fullFeeJmd: plan.feeJmd.toFixed(2),
        freeShipping: !hasFree
          ? null
          : {
              applies: plan.funding !== null,
              sellerPaysJmd: (plan.funding?.vendorJmd ?? new Decimal(0)).toFixed(2),
              capped: plan.funding?.capped ?? false,
              // Why it doesn't apply this time; the customer pays the fee.
              reason: plan.freeReason,
              // The business can't cover it: this option can't be chosen.
              blocked: plan.unfunded ? `${group[0].shipper.name} can't cover free delivery on this order right now — choose another option` : null,
            },
        express: false,
      });
      const options = [];
      const offered = deliveryOptionsFor(seller, isleDash, Math.max(units, 1));
      for (const option of offered.filter((o) => o.method !== 'PICKUP')) {
        if (!allowed(option.method)) continue;
        const rate = rateFor(seller, option.method, isleDash);
        if (!rate || !sellerAvailable.length) {
          options.push({ ...option, fullFeeJmd: option.feeJmd, freeShipping: null, express: false, courier: null });
          continue;
        }
        const plan = planDelivery(sellerAvailable, option.method, rate, isleDash, ctx);
        options.push({ ...decorate(option, plan), courier: null });
        // Right after standard IsleDash: Express, when a driver can take it now.
        if (option.method === 'ISLEDASH' && (await expressAvailable(isleDashPricing, sellerAvailable))) {
          const surcharge = isleDashPricing.expressSurchargeJmd;
          const express = decorate(option, withExpress(plan, surcharge));
          options.push({
            ...express,
            method: 'ISLEDASH_EXPRESS' as const,
            label: 'IsleDash Express',
            detail: `Priority delivery — a driver nearby can take it now${option.detail ? ` · ${option.detail}` : ''}`,
            firstItemFeeJmd: new Decimal(option.firstItemFeeJmd).plus(surcharge).toFixed(2),
            express: true,
            expressSurchargeJmd: surcharge.toFixed(2),
            courier: null,
          });
        }
      }
      // The business's couriers, each at its own price for the whole delivery.
      if (sellerAvailable.length) {
        const job = courierJob(sellerAvailable, isleDash, toParish);
        for (const c of couriers) {
          const optionKey = `${COURIER_PREFIX}${c.id}`;
          if (!allowed(optionKey)) continue;
          const { rate } = courierRate(c, job);
          if (!rate) continue;
          const plan = planDelivery(sellerAvailable, optionKey, rate, isleDash, ctx);
          options.push({
            ...decorate(courierOption(c, optionKey, rate), plan),
            courier: { id: c.id, name: c.companyName, deliveryTime: c.deliveryTime },
          });
        }
      }
      // Pickup last: always free.
      const pickup = offered.find((o) => o.method === 'PICKUP');
      if (pickup && allowed('PICKUP')) options.push({ ...pickup, fullFeeJmd: pickup.feeJmd, freeShipping: null, express: false, courier: null });

      return {
        key,
        name: group[0].sellerName,
        units,
        options,
        // The business ships, but not one way all these items allow.
        optionsUnavailableReason:
          !options.length && (offered.length || couriers.length)
            ? sellerAvailable.length > 1
              ? `These items from ${group[0].sellerName} can't ship together — buy them in separate orders`
              : `${group[0].sellerName} can't ship this item right now`
            : null,
        isleDashUnavailable: allowed('ISLEDASH') ? isleDashUnavailableReason(seller, isleDash) : null,
        freeShippingTerms: hasFree ? describeFreeShipping(seller) : null,
      };
    }));

    // Who pays WiPay's card fee (WIPAY_FEE_STRUCTURE) — the cart says so
    // before the customer leaves for WiPay, where any fee is added.
    res.json({ items: lines, sellers, deliveryParish: toParish, cardFeePaidBy: CARD_FEE_PAID_BY[await effectiveFeeStructure()] });
  } catch (err) {
    next(err);
  }
});

/**
 * A checkout stopped because a business couldn't cover its free shipping:
 * tells the business (live, and on record for its Free Shipping card), so it
 * can change its offer. Best-effort: the customer's error stands regardless.
 */
async function notifyUnfundedFreeShipping(req: Request, err: unknown) {
  if (!(err instanceof FreeShippingUnfundedError)) return;
  try {
    await recordAuditEvent(req, {
      action: 'free_shipping.checkout_blocked',
      targetType: err.seller.kind,
      targetId: err.seller.id,
      metadata: { ...err.detail },
    });
    getSocketServer().to(`${err.seller.kind}_${err.seller.id}`).emit('FREE_SHIPPING_BLOCKED', { ...err.detail });
  } catch {
    // No socket server (a script), or the record failed — the customer was still told.
  }
}

// Places the whole cart — see placeCheckout.
ordersRouter.post('/checkout', requireAuth, requireRole(UserRole.CUSTOMER, UserRole.ADMIN), async (req, res, next) => {
  try {
    const orders = await placeCheckout(req.user!.sub, checkoutSchema.parse(req.body)).catch(async (err) => {
      await notifyUnfundedFreeShipping(req, err);
      throw err;
    });
    // One WiPay payment for the whole cart. The orders are placed either way:
    // if paying can't start, the customer can pay for them later.
    res.status(201).json({ orders, payment: await paymentFor(req, orders.map((o) => o.id)) });
  } catch (err) {
    next(err);
  }
});

// One item on its own — kept for clients that predate whole-cart checkout
// (the IsleVendor mobile app). The same as /checkout with a single line.
const singleCheckoutSchema = lineSchema
  .extend({
    // Defaults to IsleDash: every business offered it before delivery
    // options existed.
    deliveryMethod: deliveryMethodSchema.default('ISLEDASH'),
    // Leave out to deliver to the customer's saved address.
    deliveryAddress: z.string().trim().min(1).max(500).optional(),
    deliveryLocation: mapPinSchema.nullish(),
    deliveryParish: deliveryParishSchema,
  });

ordersRouter.post('/', requireAuth, requireRole(UserRole.CUSTOMER, UserRole.ADMIN), async (req, res, next) => {
  try {
    const { deliveryMethod, deliveryAddress, deliveryLocation, deliveryParish, ...line } = singleCheckoutSchema.parse(req.body);
    const resolved = await resolveLine(prisma, line, await getIsleDashPricing());
    if (!resolved) throw new HttpError(404, line.kind === 'STORE' ? 'Product not found or inactive' : 'Listing not found or inactive');

    const [order] = await placeCheckout(req.user!.sub, {
      items: [line],
      deliveryMethods: { [resolved.sellerKey]: deliveryMethod },
      deliveryAddress,
      deliveryLocation,
      deliveryParish,
    }).catch(async (err) => {
      await notifyUnfundedFreeShipping(req, err);
      throw err;
    });
    const payment = await paymentFor(req, [order.id]);
    res.status(201).json({ ...order, checkoutUrl: payment?.checkoutUrl ?? null, paymentId: payment?.id ?? null });
  } catch (err) {
    next(err);
  }
});

// The customer's own order history — powers the Account page's Orders tab.
// Registered before `/:id` below, otherwise Express would match "mine" as an id.
// Normalized into a flat, display-ready shape (one item per order, same
// "one product per order" assumption as checkout) rather than making the
// frontend reach into storeListing vs. shopProduct itself.
ordersRouter.get('/mine', requireAuth, async (req, res, next) => {
  try {
    const orders = await prisma.order.findMany({
      // Return pickups show on the order they return (modules/settlement), not as orders.
      where: { customerId: req.user!.sub, returnOfOrderId: null },
      include: {
        items: ITEMS_IN_ORDER,
        ratings: true,
        resellerStore: { select: { storeName: true, userId: true } },
        shop: { select: { shopName: true } },
        // Tracking numbers and where each box is — never label codes.
        packages: { where: { status: { not: 'CANCELLED' } }, orderBy: { sequence: 'asc' }, select: { trackingNumber: true, sequence: true, status: true, pickedUpAt: true, deliveredAt: true } },
        deliveryProof: { select: { receiptNumber: true } },
        returnRequest: { select: { id: true, status: true, reason: true, declineReason: true, refundJmd: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(
      orders.map((o) => {
        const ratingOf = (listingId: string | null) => o.ratings.find((r) => (r.storeListingId ?? r.shopProductId) === listingId);
        return {
          id: o.id,
          status: o.status,
          createdAt: o.createdAt,
          quantity: o.quantity,
          totalPaidJmd: o.totalPaidJmd,
          deliveryMethod: o.deliveryMethod,
          // The courier the seller sends it with (chosen by the buyer at checkout, or added by the seller).
          courierName: o.deliveryMethod === 'SELLER_DELIVERY' ? o.courierName : null,
          isExpress: o.isExpress,
          deliveryAddress: o.deliveryAddress,
          shipmentNumber: o.shipmentNumber,
          packages: o.packages,
          // The code to give the driver at the door, while it's on the way.
          deliveryCode: customerCodeView(o),
          receiptNumber: o.deliveryProof?.receiptNumber ?? null,
          // Returns (modules/settlement): until when one can be asked for, and any request.
          returnableUntil: returnWindowEnd(o),
          returnRequest: o.returnRequest,
          // Where an unpaid order's "Pay now" goes (the payment status page).
          checkoutPaymentId: o.checkoutPaymentId,
          sellerName: o.resellerStore?.storeName ?? o.shop?.shopName ?? null,
          // Who the customer can message about it (modules/messages): the
          // seller always once paid; a driver once assigned; a reseller only
          // on a reseller's own store. No ids or contact details.
          messaging: {
            open: o.status !== 'AWAITING_PAYMENT',
            driver: Boolean(o.driverId),
            reseller: Boolean(o.resellerStore?.userId),
          },
          items: o.items.map((item) => {
            const rating = ratingOf(item.storeListingId ?? item.shopProductId);
            return { ...toItemView(item), myRating: rating?.rating ?? null, myComment: rating?.comment ?? null };
          }),
          // A one-line summary and the first item, for clients that show one
          // product per order. listingId doubles as the /product/:id route param.
          itemTitle: summarizeItems(o.items),
          itemImageUrl: o.items[0]?.imageUrl ?? null,
          listingId: o.items[0] ? (o.items[0].storeListingId ?? o.items[0].shopProductId) : null,
        };
      }),
    );
  } catch (err) {
    next(err);
  }
});

// Where an order is: its status and timeline, an outside courier's tracking,
// a failed delivery's reason, and — only while an IsleDash driver has it out
// for delivery — the driver's last position and a rough arrival time
// (lib/liveTracking.ts). Participants only, like GET /:id below.
ordersRouter.get('/:id/live', requireAuth, async (req, res, next) => {
  try {
    const { order } = await assertOrderAccess(String(req.params.id), req.user!);
    const full = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: ORDER_LIVE_INCLUDE });
    res.json(await liveTracking(full, await getIsleDashPricing()));
  } catch (err) {
    next(err);
  }
});

// Participants only (customer, assigned driver, the selling warehouse/
// reseller/shop, or an admin), each with their own slice of the order — see
// lib/orderAccess.ts.
ordersRouter.get('/:id', requireAuth, async (req, res, next) => {
  try {
    const { order, access } = await assertOrderAccess(String(req.params.id), req.user!);
    const items = await prisma.orderItem.findMany({ where: { orderId: order.id }, ...ITEMS_IN_ORDER });
    res.json({ ...toOrderDto(order, access), items: items.map(toItemView) });
  } catch (err) {
    next(err);
  }
});
