import { Decimal } from 'decimal.js';
import { Prisma, type Order } from '@prisma/client';
import { prisma } from './prisma.js';
import { HttpError } from '../middleware/errorHandler.js';
import { getIsleDashPricing } from './platformSettings.js';
import { breakdownToJson, isleDashQuote, sellerPin, splitIsleDashFee, type MapPin } from './isleDashPricing.js';
import { canonicalParish } from './parishes.js';
import { pickupPointOf } from './logistics.js';

// Paid IsleDash return pickups (the user's rule, 2026-12-02): a customer with
// an approved return can pay for a driver to collect the item and bring it
// back to the business. The trip is an order of its own — the "return
// trip" — whose only charge is the delivery, priced like any IsleDash
// delivery but from the customer to the business. It's paid through WiPay
// like any order; once paid it goes straight to the business's drivers. The
// driver collects with the customer's code; when the business confirms the
// item is back, the driver is paid and the customer refunded the item cost.

const pinOf = (lat: Prisma.Decimal | null, lng: Prisma.Decimal | null): MapPin | null => (lat !== null && lng !== null ? { latitude: Number(lat), longitude: Number(lng) } : null);

/** Where the item goes back to: the business's pickup point, with a pin when there is one. */
async function destinationOf(order: Order) {
  const point = await pickupPointOf(order);
  const business = order.shopId
    ? await prisma.shop.findUniqueOrThrow({ where: { id: order.shopId }, select: { pinLatitude: true, pinLongitude: true, parish: true } })
    : await prisma.warehouse.findUniqueOrThrow({ where: { id: order.warehouseId! }, select: { pinLatitude: true, pinLongitude: true, parish: true } });
  const pin = point?.latitude != null && point.longitude != null ? { latitude: point.latitude, longitude: point.longitude } : sellerPin(business);
  return { pin, parish: canonicalParish(point?.parish ?? business.parish), address: point ? `${point.name} — ${point.address}${point.parish ? `, ${point.parish}` : ''}` : null };
}

/** What a return pickup for `order` costs, or why IsleDash can't do it. */
export async function quoteReturnTrip(order: Order) {
  const pricing = await getIsleDashPricing();
  const to = await destinationOf(order);
  const from = pinOf(order.deliveryLatitude, order.deliveryLongitude);
  const weight = new Decimal((order.packedWeightLb ?? order.deliveryWeightLb ?? 0).toString());
  const quote = isleDashQuote(
    pricing,
    from,
    to.pin,
    weight,
    { fromParish: canonicalParish(order.deliveryParish), toParish: to.parish },
    {
      fragile: false,
      refrigerated: order.needsRefrigeration,
      longestSideIn: order.packageLongestSideIn === null ? null : new Decimal(order.packageLongestSideIn.toString()),
      heaviestPackageLb: weight,
    },
  );
  if (!quote.available || !quote.rate) return { available: false as const, reason: quote.reason ?? 'IsleDash can’t collect this return' };
  const fee = quote.rate.baseFeeJmd.plus(quote.rate.perDeliveryJmd ?? 0).toDecimalPlaces(2);
  const split = splitIsleDashFee(pricing, fee);
  return { available: true as const, feeJmd: fee, split, quote, destination: to };
}

/**
 * The return trip for `order`, waiting for payment: one already started, or
 * a new one. Only one trip is open at a time; a failed or refunded one can
 * be booked again.
 */
export async function bookReturnTrip(order: Order): Promise<Order> {
  const open = await prisma.order.findFirst({ where: { returnOfOrderId: order.id, status: { in: ['AWAITING_PAYMENT', 'READY_FOR_PICKUP', 'PICKED_UP'] } } });
  if (open) {
    if (open.status !== 'AWAITING_PAYMENT') throw new HttpError(409, 'A driver is already booked to collect this return');
    return open;
  }
  const q = await quoteReturnTrip(order);
  if (!q.available) throw new HttpError(409, q.reason);
  return prisma.order.create({
    data: {
      customerId: order.customerId,
      shopId: order.shopId,
      warehouseId: order.warehouseId,
      resellerStoreId: order.resellerStoreId,
      returnOfOrderId: order.id,
      status: 'AWAITING_PAYMENT',
      deliveryMethod: 'ISLEDASH',
      quantity: order.quantity,
      // Only the delivery: nothing is sold on a return trip.
      totalPaidJmd: q.feeJmd.toFixed(2),
      wholesaleTotalJmd: '0',
      resellerMarginJmd: '0',
      platformCommissionJmd: '0',
      driverFeeJmd: q.split.driverJmd.toFixed(2),
      isleDashCommissionJmd: q.split.platformJmd.toFixed(2),
      // Where it's going: the business. (Where it's collected from is the
      // original order's address — see lib/logistics.ts pickupPointOf.)
      deliveryAddress: q.destination.address ?? 'The seller’s address',
      deliveryParish: q.destination.parish,
      deliveryLatitude: q.destination.pin?.latitude ?? null,
      deliveryLongitude: q.destination.pin?.longitude ?? null,
      deliveryDistanceKm: q.quote.distanceKm?.toFixed(2) ?? null,
      deliveryWeightLb: q.quote.weightLb.toFixed(2),
      packageLongestSideIn: order.packageLongestSideIn,
      needsRefrigeration: order.needsRefrigeration,
      isleDashQuote: { returnTrip: true, feeJmd: q.feeJmd.toFixed(2), driverJmd: q.split.driverJmd.toFixed(2), platformJmd: q.split.platformJmd.toFixed(2), breakdown: q.quote.breakdown ? breakdownToJson(q.quote.breakdown) : null } as Prisma.InputJsonObject,
    },
  });
}

/** The open (or latest) return trip for an order, if any. */
export const returnTripOf = (orderId: string) => prisma.order.findFirst({ where: { returnOfOrderId: orderId }, orderBy: { createdAt: 'desc' } });
