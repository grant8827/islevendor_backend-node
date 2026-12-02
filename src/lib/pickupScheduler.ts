import { prisma } from './prisma.js';
import { SCHEDULE_LEAD_MS } from './logistics.js';
import { offerReadyOrder } from '../modules/dispatch/dispatch.routes.js';

// Scheduled pickups (lib/logistics.ts): an IsleDash order marked ready with
// a pickup window later on isn't offered to drivers until the window is
// about to open. Every minute, this offers the ones that are due. Each is
// claimed before it's offered, so two servers never offer the same order.

const INTERVAL_MS = 60_000;

/** Offers every due scheduled pickup; returns how many went out. */
export async function runDuePickupOffers(now = new Date()): Promise<number> {
  const due = await prisma.order.findMany({
    where: {
      status: 'READY_FOR_PICKUP',
      deliveryMethod: 'ISLEDASH',
      driverId: null,
      pickupOfferedAt: null,
      pickupWindowStart: { lte: new Date(now.getTime() + SCHEDULE_LEAD_MS) },
    },
    take: 50,
  });
  let offered = 0;
  for (const order of due) {
    const claimed = await prisma.order.updateMany({ where: { id: order.id, pickupOfferedAt: null }, data: { pickupOfferedAt: now } });
    if (!claimed.count) continue;
    try {
      await offerReadyOrder(order);
      offered += 1;
    } catch (err) {
      console.error(`[pickups] Couldn’t offer order ${order.id}:`, (err as Error).message);
    }
  }
  return offered;
}

export function startPickupScheduler() {
  const timer = setInterval(() => {
    runDuePickupOffers().catch((err) => console.error('[pickups]', (err as Error).message));
  }, INTERVAL_MS);
  timer.unref();
  return timer;
}
