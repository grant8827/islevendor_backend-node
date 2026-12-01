import type { Prisma } from '@prisma/client';
import { prisma } from './prisma.js';
import { deliveryKm, type IsleDashPricing } from './isleDashPricing.js';
import { pinOf } from './orderAccess.js';

// An order's delivery as its customer, seller or driver follows it (GET
// /orders/:id/live). The driver's position is shared only while they have
// this order out for delivery (PICKED_UP) — never before pickup, never after
// — and the arrival time is a rough guide: road km at an average city speed.

const AVERAGE_KMH = 30;

export const ORDER_LIVE_INCLUDE = {
  trackingEvents: { orderBy: { createdAt: 'asc' } },
  driver: { select: { fullName: true } },
} as const satisfies Prisma.OrderInclude;

type LiveOrder = Prisma.OrderGetPayload<{ include: typeof ORDER_LIVE_INCLUDE }>;

async function driverPosition(driverId: string) {
  const rows = await prisma.$queryRaw<{ lat: number; lng: number }[]>`
    SELECT ST_Y(current_location) AS lat, ST_X(current_location) AS lng
    FROM driver_profiles WHERE user_id = ${driverId}::uuid AND current_location IS NOT NULL
  `;
  return rows[0] ? { latitude: Number(rows[0].lat), longitude: Number(rows[0].lng) } : null;
}

export async function liveTracking(order: LiveOrder, pricing: Pick<IsleDashPricing, 'roadAdjustPercent'>) {
  let live = null;
  if (order.status === 'PICKED_UP' && order.deliveryMethod === 'ISLEDASH' && order.driverId) {
    const at = await driverPosition(order.driverId);
    const to = pinOf(order);
    if (at) {
      const km = to ? deliveryKm(pricing, at, to) : null;
      live = {
        driverLocation: at,
        distanceKm: km?.toFixed(1) ?? null,
        etaMinutes: km ? Math.max(1, Math.round(km.dividedBy(AVERAGE_KMH).times(60).toNumber())) : null,
      };
    }
  }
  return {
    id: order.id,
    status: order.status,
    deliveryMethod: order.deliveryMethod,
    isExpress: order.isExpress,
    driverName: order.driver?.fullName ?? null,
    events: order.trackingEvents.map((e) => ({ status: e.status, note: e.note, createdAt: e.createdAt })),
    courier: order.courierName ? { name: order.courierName, trackingNumber: order.trackingNumber, trackingUrl: order.trackingUrl } : null,
    failure: order.deliveryFailureReason
      ? { reason: order.deliveryFailureReason, note: order.deliveryFailureNote, at: order.deliveryFailedAt }
      : null,
    returnedAt: order.returnedAt,
    deliveredAt: order.deliveredAt,
    live,
  };
}

