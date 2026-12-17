import { Router } from 'express';
import { z } from 'zod';
import { UserRole } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requireRole, type AuthTokenPayload } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { assertWarehouseAccess } from '../../lib/warehouseAccess.js';
import { getSocketServer } from '../../lib/socket.js';
import { offerJobToDrivers, claimJobForDriver } from './dispatch.gateway.js';
import { logTrackingEvent } from '../../lib/tracking.js';
import { env } from '../../env.js';
import { toOrderDto } from '../../lib/orderAccess.js';
import { isAcceptedByOrderSeller, isDriverOnline, isEligibleDriver, OFFLINE_MESSAGE } from '../../lib/driverEligibility.js';
import { assertApprovedSeller } from '../../lib/eligibility.js';
import { releaseEscrowForOrder } from '../ledger/ledger.service.js';
import { ITEMS_IN_ORDER, toItemView } from '../../lib/orderItems.js';
import { consumePickupToken, issuePickupToken, verifyPickupToken } from '../../lib/pickupToken.js';
import { checkDeliveryPhoto } from '../../lib/ocrClient.js';
import { localUpload } from '../uploads/uploads.routes.js';
import { driversForJob } from '../../lib/driverMatching.js';
import { emailPickupToDrivers } from '../../lib/pickupEmail.js';
import { driverFitProblem, needsOfOrder } from '../../lib/vehicleCapacity.js';
import { userRoom } from '../../lib/sessions.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { summarizeItems } from '../../lib/orderItems.js';
import type { Order } from '@prisma/client';
import { assertAll, movePackages } from '../../lib/packages.js';
import {
  assertLocationOf,
  courierQuote,
  orderOwner,
  ownerWhere,
  pickupPointOf,
  pickupScheduleSchema,
  scheduleData,
  suggestedPickupLocation,
  trackingUrlFor,
  waitsForWindow,
} from '../../lib/logistics.js';

export const dispatchRouter = Router();
// Cap on how many online drivers get the broadcast — a genuine fan-out to
// "every online driver in range" is fine at this scale, but an unbounded
// LIMIT-less query is one to avoid regardless.
const MAX_DRIVERS_OFFERED = 20;

const READY_NOTES = {
  ISLEDASH: 'Boxed and ready for pickup',
  PICKUP: 'Ready for the customer to collect',
  SELLER_DELIVERY: 'Ready to go out with the seller’s own delivery',
} as const;

/** Loads an order and confirms `user` is the shop/warehouse that packs it. */
export async function loadOrderForSeller(orderId: string, user: AuthTokenPayload) {
  const existing = await prisma.order.findUnique({
    where: { id: orderId },
    include: { shop: true },
  });
  if (!existing) throw new HttpError(404, 'Order not found');

  if (existing.shopId) {
    if (existing.shop?.userId !== user.sub && user.role !== UserRole.ADMIN) {
      throw new HttpError(403, 'You do not own this order');
    }
  } else if (existing.warehouseId) {
    // Warehouse staff pack and dispatch orders too, not just the owner.
    const { warehouse } = await assertWarehouseAccess(existing.warehouseId, user);
    assertApprovedSeller(warehouse, 'warehouse');
  } else {
    throw new HttpError(403, 'You do not own this order');
  }
  if (existing.shop) assertApprovedSeller(existing.shop, 'shop');
  return existing;
}

// Warehouse (or shop) finishes packing -> broadcast a JOB_OFFER to every
// online, KYC-approved driver within 10km *whom this business has accepted
// as one of its couriers* (an APPROVED DeliveryApplication) at once (up to
// MAX_DRIVERS_OFFERED);
// first to accept gets it (see dispatch.gateway.ts's driver:acceptJob). The
// query still orders nearest-first — harmless to keep, just no longer
// meaningful now that every driver up to the cap gets the same offer at the
// same time rather than one at a time.
dispatchRouter.post('/orders/:id/ready', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const existing = await loadOrderForSeller(String(req.params.id), req.user!);
    // Where and when the driver collects it (lib/logistics.ts): now, or in
    // a window. Optional; without it, now, from the usual place.
    const schedule = pickupScheduleSchema.parse(req.body ?? {});
    await assertLocationOf(schedule.pickupLocationId, orderOwner(existing));
    const pickupLocationId = schedule.pickupLocationId !== undefined ? schedule.pickupLocationId : (existing.pickupLocationId ?? (await suggestedPickupLocation(existing)));
    const packages = await prisma.orderPackage.findMany({ where: { orderId: existing.id } });

    // IsleDash: every package needs its label printed and attached first
    // (lib/packages.ts), and packages bigger than the quote an admin's OK.
    if (existing.deliveryMethod === 'ISLEDASH' && existing.status === 'PACKING') {
      if (packages.length === 0) throw new HttpError(409, 'Set up this order’s packages and print their labels first');
      assertAll(packages, ['LABEL_GENERATED', 'READY_FOR_PICKUP'], 'Print the labels for every package first — still to print or fix');
      if (!existing.labelsAttachedAt) throw new HttpError(409, 'Confirm the labels are attached to the packages first');
      if (existing.packagesExceedQuote && !existing.packageOverrideAt) {
        throw new HttpError(409, 'The packages are bigger or heavier than the delivery was priced for — IsleVendor has to approve that before pickup');
      }
    }

    // PACKING -> READY_FOR_PICKUP, once: a repeated press (or an order that
    // isn't paid for yet, or was refunded) changes nothing.
    const moved = await prisma.$transaction(async (tx) => {
      const result = await tx.order.updateMany({
        where: { id: existing.id, status: 'PACKING' },
        data: { status: 'READY_FOR_PICKUP', pickupLocationId, pickupOfferedAt: null, ...scheduleData(schedule) },
      });
      if (result.count === 0) return false;
      await movePackages(tx, existing.id, ['LABEL_GENERATED'], 'READY_FOR_PICKUP');
      const count = packages.filter((p) => p.status !== 'CANCELLED').length;
      const boxes = count > 1 ? ` — ${count} packages` : '';
      const when = schedule.when === 'SCHEDULED' ? ` — pickup ${windowText(schedule.windowStart!, schedule.windowEnd!)}` : '';
      await logTrackingEvent(tx, existing.id, 'READY_FOR_PICKUP', { note: `${READY_NOTES[existing.deliveryMethod]}${boxes}${when}` });
      return true;
    });
    if (!moved) {
      throw new HttpError(409, `This order can't be marked ready (status: ${existing.status.replaceAll('_', ' ')})`);
    }
    const order = await prisma.order.findUniqueOrThrow({ where: { id: existing.id } });

    // Only IsleDash orders go out to drivers. A pickup waits for the
    // customer; the seller's own delivery is theirs to run — either way the
    // seller finishes it with POST /orders/:id/complete below.
    if (order.deliveryMethod !== 'ISLEDASH') {
      return res.json({ order, dispatched: false, reason: READY_NOTES[order.deliveryMethod] });
    }

    // A pickup scheduled for later waits for its window (lib/pickupScheduler.ts).
    if (waitsForWindow(order)) {
      return res.json({ order, dispatched: false, reason: `Scheduled — offered to your drivers when the pickup window opens (${windowText(order.pickupWindowStart!, order.pickupWindowEnd!)})` });
    }
    res.json({ order, ...(await offerReadyOrder(order)) });
  } catch (err) {
    next(err);
  }
});

/** "Tue 2 Dec, 2:00–4:00 pm", in Jamaica time. */
export function windowText(start: Date, end: Date) {
  const day = start.toLocaleDateString('en-JM', { timeZone: 'America/Jamaica', weekday: 'short', day: 'numeric', month: 'short' });
  const time = (d: Date) => d.toLocaleTimeString('en-JM', { timeZone: 'America/Jamaica', hour: 'numeric', minute: '2-digit' });
  return `${day}, ${time(start)}–${time(end)}`;
}

/**
 * Offers a ready IsleDash order to the business's accepted drivers near its
 * pickup point whose vehicle can carry it, and records when it went out.
 * Unassigned orders also stay on the job board either way.
 */
export async function offerReadyOrder(order: Order): Promise<{ dispatched: boolean; offeredTo?: string[]; reason?: string }> {
  await prisma.order.update({ where: { id: order.id }, data: { pickupOfferedAt: new Date() } });
  const point = await pickupPointOf(order);
  const at = point?.latitude != null && point.longitude != null ? { latitude: point.latitude, longitude: point.longitude } : null;
  const driverIds = await driversForJob(sellerOf(order), needsOfOrder(order), MAX_DRIVERS_OFFERED, at);
  if (driverIds.length === 0) {
    return { dispatched: false, reason: 'None of your accepted drivers who can carry this are online within 10km — it stays on the IsleDash job board for them' };
  }
  await offerJobToDrivers(getSocketServer(), order.id, driverIds, { express: order.isExpress });
  // The same drivers get an email with the details; they take the job by
  // logging in. Not awaited: the seller shouldn't wait on a mail server.
  const window = order.pickupWindowStart && order.pickupWindowEnd ? windowText(order.pickupWindowStart, order.pickupWindowEnd) : null;
  void emailPickupToDrivers(order, driverIds, point, window);
  return { dispatched: true, offeredTo: driverIds };
}

const deliveredSchema = z.object({
  proofOfDeliveryImageUrl: z.string().min(1, 'proofOfDeliveryImageUrl is required').max(500),
  // What the photo shows: the package with the recipient's ID, or with the
  // recipient. The driver picks one and confirms the photo shows it.
  proofType: z.enum(['PACKAGE_WITH_ID', 'PACKAGE_WITH_RECIPIENT'], {
    message: 'Say what the photo shows: the package with the recipient, or with their ID',
  }),
  confirmed: z.literal(true, { message: 'Confirm the photo clearly shows the package and the recipient or their ID' }),
});

const PROOF_LABELS = { PACKAGE_WITH_ID: "the package with the recipient's ID", PACKAGE_WITH_RECIPIENT: 'the package with the recipient' } as const;

dispatchRouter.post('/orders/:id/delivered', requireAuth, requireRole(UserRole.DRIVER, UserRole.ADMIN), async (req, res, next) => {
  try {
    const { proofOfDeliveryImageUrl, proofType } = deliveredSchema.parse(req.body ?? {});

    const order = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!order) throw new HttpError(404, 'Order not found');
    if (order.driverId !== req.user!.sub) throw new HttpError(403, 'You are not assigned to this order');
    if (order.status !== 'PICKED_UP') {
      throw new HttpError(409, `This order can't be marked delivered (status: ${order.status.replaceAll('_', ' ')}) — scan the label when you collect it first`);
    }
    // Every package scanned at the door (lib/packages.ts). Older orders have none.
    if (order.returnOfOrderId) throw new HttpError(409, 'The business confirms a return when it’s back with them');
    // Orders with packages finish with the customer's code and a signature
    // (POST /dispatch/orders/:id/complete-delivery); older ones with a photo.
    if (await prisma.orderPackage.count({ where: { orderId: order.id } })) {
      throw new HttpError(409, 'Ask the customer for their delivery code, then have them sign');
    }

    // backend-fastapi looks for the person or ID the photo should show. It
    // never blocks the delivery — a FLAGGED photo is for the seller and an
    // admin to look at (a dark doorstep shouldn't leave a driver stuck).
    const file = localUpload(proofOfDeliveryImageUrl);
    const photo = file ? await checkDeliveryPhoto(file.path, file.mimeType, proofType) : { check: 'NOT_CHECKED' as const, note: 'The photo isn’t stored on this server' };

    const updated = await prisma.$transaction(async (tx) => {
      // PICKED_UP -> DELIVERED, once. The status condition is the
      // race-decider: a repeated or concurrent call matches zero rows, so
      // escrow below can only ever be released a single time per order, and
      // never for one that was refunded or isn't out for delivery.
      const delivered = await tx.order.updateMany({
        where: { id: order.id, driverId: req.user!.sub, status: 'PICKED_UP' },
        data: {
          status: 'DELIVERED',
          proofOfDeliveryImageUrl,
          proofOfDeliveryType: proofType,
          proofOfDeliveryCheck: photo.check,
          proofOfDeliveryNote: photo.note,
          deliveredAt: new Date(),
        },
      });
      if (delivered.count === 0) {
        throw new HttpError(409, `This order can't be marked delivered (status: ${order.status.replaceAll('_', ' ')})`);
      }
      const flagged = photo.check === 'FLAGGED' ? ` — photo flagged for a look: ${photo.note}` : '';
      await logTrackingEvent(tx, order.id, 'DELIVERED', { note: `Delivered — photo of ${PROOF_LABELS[proofType]}${flagged}`, postedBy: req.user!.sub });

      await releaseEscrowForOrder(tx, order.id);

      return tx.order.findUniqueOrThrow({ where: { id: order.id } });
    });

    // Live "delivered!" signal for whichever seller owns this order — the
    // warehouse/shop dashboard joins its own room (warehouse:join/shop:join,
    // see dispatch.gateway.ts) purely to receive this. Their Orders tab
    // already shows the proof photo on refresh regardless, so a client that
    // isn't connected/listening loses nothing but the live toast.
    const room = updated.shopId ? `shop_${updated.shopId}` : `warehouse_${updated.warehouseId}`;
    getSocketServer().to(room).emit('ORDER_DELIVERED', {
      orderId: updated.id,
      proofOfDeliveryImageUrl: updated.proofOfDeliveryImageUrl,
      proofOfDeliveryCheck: updated.proofOfDeliveryCheck,
      deliveredAt: updated.deliveredAt,
    });

    res.json(updated);
  } catch (err) {
    next(err);
  }
});

const postNoteSchema = z.object({
  note: z.string().min(1),
});

// A driver's free-text update on an active delivery, without changing its
// status — "stuck in traffic", "buyer not answering the door", etc. Shows
// up on the warehouse/shop/reseller Orders tab's Tracking sub-tab alongside
// the automatic status-change events (see src/lib/tracking.ts).
dispatchRouter.post('/orders/:id/note', requireAuth, requireRole(UserRole.DRIVER, UserRole.ADMIN), async (req, res, next) => {
  try {
    const { note } = postNoteSchema.parse(req.body);

    const order = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!order) throw new HttpError(404, 'Order not found');
    if (order.driverId !== req.user!.sub) throw new HttpError(403, 'You are not assigned to this order');

    await logTrackingEvent(prisma, order.id, order.status, { note, postedBy: req.user!.sub });

    const room = order.shopId ? `shop_${order.shopId}` : `warehouse_${order.warehouseId}`;
    getSocketServer().to(room).emit('ORDER_TRACKING_UPDATE', { orderId: order.id, note });

    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Mints the signed, expiring token a shipping label's QR code carries (see
// printLabel.js and lib/pickupToken.ts). Called each time the seller prints
// a label; printing again invalidates the earlier label's token.
dispatchRouter.post('/orders/:id/pickup-token', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const order = await loadOrderForSeller(String(req.params.id), req.user!);
    if (order.status !== 'PACKING' && order.status !== 'READY_FOR_PICKUP') {
      throw new HttpError(409, `A pickup label can't be issued for this order (status: ${order.status.replaceAll('_', ' ')})`);
    }
    if (order.deliveryMethod !== 'ISLEDASH') {
      throw new HttpError(409, 'This order isn’t going out with IsleDash, so it has no driver pickup code');
    }
    if (await prisma.orderPackage.count({ where: { orderId: order.id } })) {
      throw new HttpError(409, 'This order’s packages each have their own label — print those from Packages');
    }
    res.status(201).json(await issuePickupToken(order.id));
  } catch (err) {
    next(err);
  }
});

const scanPickupSchema = z.object({
  token: z.string().min(1).max(200).optional(),
});

// Confirms physical pickup by scanning the QR code printed on the shipping
// label (see printLabel.js) — the only way an IsleDash order becomes
// PICKED_UP. Two cases:
//  - The driver accepted the job in the app (it's assigned to them, still
//    READY_FOR_PICKUP): scanning at the seller marks it picked up.
//  - Nobody has the job yet, and a driver holding the box scans it: they
//    claim it and pick it up in one step. Whoever scans first wins, same as
//    accepting in-app (see claimJobForDriver).
// Re-scanning a package already picked up by the same driver is a harmless
// no-op that just returns the order again, so the scan can be retried.
//
// Picking up needs the label's signed token, not just the order id in the
// URL — the token is the proof of holding the physical label — and it's
// burned on success. Every failure a caller without the package can hit
// returns the same 403, so this endpoint can't be used to probe order ids.
dispatchRouter.post('/orders/:id/scan-pickup', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const orderId = String(req.params.id);
    const { token } = scanPickupSchema.parse(req.body ?? {});
    const driverId = req.user!.sub;
    const denied = new HttpError(403, 'This pickup code is invalid or has expired — ask the seller to reprint the label');

    if (!(await isEligibleDriver(req.user!))) {
      throw new HttpError(403, 'Your driver account is not approved for deliveries yet');
    }

    const order = /^[0-9a-f-]{36}$/i.test(orderId) ? await prisma.order.findUnique({ where: { id: orderId } }) : null;
    // An order set up with packages is collected package by package (POST /dispatch/scan).
    if (order && (await prisma.orderPackage.count({ where: { orderId } }))) {
      throw new HttpError(409, 'Scan each package’s own label to pick this order up');
    }
    const alreadyPickedUp = order?.status === 'PICKED_UP' && order.driverId === driverId;

    if (!alreadyPickedUp) {
      const nonce = order ? await verifyPickupToken(orderId, token) : null;
      if (!order || !nonce) throw denied;
      // Someone else accepted this job.
      if (order.driverId && order.driverId !== driverId) throw denied;
      // Holding the label isn't enough: only a courier this business has
      // accepted may take its packages.
      if (!(await isAcceptedByOrderSeller(driverId, order))) {
        throw new HttpError(403, "You aren't one of this business's accepted drivers — apply to deliver for them first");
      }
      if (order.status !== 'READY_FOR_PICKUP') {
        throw new HttpError(409, `This package can't be picked up right now (status: ${order.status.replaceAll('_', ' ')})`);
      }

      if (order.driverId === driverId) {
        // Accepted in the app earlier; now actually collected.
        const pickedUp = await prisma.$transaction(async (tx) => {
          const result = await tx.order.updateMany({
            where: { id: orderId, driverId, status: 'READY_FOR_PICKUP' },
            data: { status: 'PICKED_UP' },
          });
          if (result.count === 0) return false;
          await logTrackingEvent(tx, orderId, 'PICKED_UP', { note: 'Picked up — label scanned', postedBy: driverId });
          return true;
        });
        if (!pickedUp) throw new HttpError(409, 'This package was just picked up');
      } else {
        const problem = await driverFitProblem(driverId, needsOfOrder(order));
        if (problem) throw new HttpError(409, `Your vehicle can't take this delivery: ${problem}`);
        const claimed = await claimJobForDriver(getSocketServer(), orderId, driverId, 'Picked up — label scanned', { pickedUp: true });
        if (!claimed) throw new HttpError(409, 'This package was just claimed by another driver');
      }
      await consumePickupToken(orderId, nonce);
    }

    // The driver's slice of the order (see lib/orderAccess.ts) plus who and
    // what they're delivering — not the seller/platform money split.
    const full = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        customer: { select: { fullName: true, phoneNumber: true } },
        storeListing: { select: { masterProduct: { select: { title: true } } } },
        shopProduct: { select: { title: true } },
        items: ITEMS_IN_ORDER,
      },
    });
    const { customer, storeListing, shopProduct, items, ...order_ } = full;
    res.json({ ...toOrderDto(order_, 'DRIVER'), customer, storeListing, shopProduct, items: items.map(toItemView) });
  } catch (err) {
    next(err);
  }
});

const completeSchema = z.object({
  note: z.string().trim().max(500).optional(),
});

// The seller finishes an order that didn't go out with IsleDash: the
// customer collected it (PICKUP), or the seller's own delivery dropped it
// off (SELLER_DELIVERY). READY_FOR_PICKUP -> DELIVERED, once, releasing
// escrow exactly as a driver's delivery would (see /orders/:id/delivered).
dispatchRouter.post('/orders/:id/complete', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const { note } = completeSchema.parse(req.body ?? {});
    const existing = await loadOrderForSeller(String(req.params.id), req.user!);
    if (existing.deliveryMethod === 'ISLEDASH') {
      throw new HttpError(409, 'IsleDash orders are completed by the driver who delivers them');
    }

    const updated = await prisma.$transaction(async (tx) => {
      const done = await tx.order.updateMany({
        where: { id: existing.id, status: 'READY_FOR_PICKUP' },
        data: { status: 'DELIVERED', deliveredAt: new Date() },
      });
      if (done.count === 0) {
        throw new HttpError(409, `This order can't be completed (status: ${existing.status.replaceAll('_', ' ')}) — mark it ready first`);
      }
      await movePackages(tx, existing.id, ['PREPARING', 'LABEL_GENERATED', 'READY_FOR_PICKUP'], 'DELIVERED', { deliveredAt: new Date() });
      const what = existing.deliveryMethod === 'PICKUP' ? 'Collected by the customer' : 'Delivered by the seller';
      await logTrackingEvent(tx, existing.id, 'DELIVERED', { note: note ? `${what} — ${note}` : what, postedBy: req.user!.sub });
      await releaseEscrowForOrder(tx, existing.id);
      return tx.order.findUniqueOrThrow({ where: { id: existing.id } });
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// ── Slice 4: job board, assignment, progress, failed deliveries, returns ────

export const sellerOf = (order: Pick<Order, 'shopId' | 'warehouseId'>) => (order.shopId ? { shopId: order.shopId } : { warehouseId: order.warehouseId! });

/** Live update to the seller's room and the customer — best-effort. */
export function notifyOrderUpdate(order: Pick<Order, 'id' | 'shopId' | 'warehouseId' | 'customerId'>, event: string, payload: Record<string, unknown>) {
  try {
    const io = getSocketServer();
    io.to(order.shopId ? `shop_${order.shopId}` : `warehouse_${order.warehouseId}`).emit(event, { orderId: order.id, ...payload });
    io.to(userRoom(order.customerId)).emit(event, { orderId: order.id, ...payload });
  } catch {
    // No socket server (a script) — they see it on their next load.
  }
}

const JOB_BOARD_LIMIT = 50;

// The IsleDash job board: every job a driver could take right now — ready,
// unassigned, from a business that has accepted them, and that their
// vehicle can carry. Express first, then oldest first. Offers over the
// socket only reach drivers online nearby for 30 seconds; this is where
// everyone else finds work.
dispatchRouter.get('/jobs', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    if (!(await isEligibleDriver(req.user!))) throw new HttpError(403, 'Your driver account is not approved for deliveries yet');
    // Offline drivers get no jobs at all — not even on the board.
    if (!(await isDriverOnline(req.user!.sub))) return res.json({ jobs: [], offline: true, note: OFFLINE_MESSAGE });
    const profile = await prisma.driverProfile.findUniqueOrThrow({ where: { userId: req.user!.sub }, select: { id: true } });
    const accepted = await prisma.deliveryApplication.findMany({ where: { driverId: profile.id, status: 'APPROVED' }, select: { shopId: true, warehouseId: true } });
    const shopIds = accepted.flatMap((a) => (a.shopId ? [a.shopId] : []));
    const warehouseIds = accepted.flatMap((a) => (a.warehouseId ? [a.warehouseId] : []));
    if (!shopIds.length && !warehouseIds.length) return res.json({ jobs: [], note: 'Apply to deliver for a business to see its jobs here' });

    const open = await prisma.order.findMany({
      where: {
        status: 'READY_FOR_PICKUP',
        deliveryMethod: 'ISLEDASH',
        driverId: null,
        OR: [{ shopId: { in: shopIds } }, { warehouseId: { in: warehouseIds } }],
      },
      include: {
        items: ITEMS_IN_ORDER,
        shop: { select: { shopName: true, addressLine: true, pickupAddress: true, parish: true } },
        warehouse: { select: { name: true, addressLine: true, parish: true } },
        pickupLocation: true,
        returnOf: { select: { deliveryAddress: true, deliveryParish: true, customer: { select: { fullName: true } }, items: { select: { title: true } } } },
      },
      orderBy: [{ isExpress: 'desc' }, { createdAt: 'asc' }],
      take: JOB_BOARD_LIMIT * 2,
    });

    const jobs = [];
    for (const o of open) {
      const problem = await driverFitProblem(req.user!.sub, needsOfOrder(o));
      jobs.push({
        id: o.id,
        isExpress: o.isExpress,
        itemTitle: o.returnOf ? `Return: ${summarizeItems(o.returnOf.items)}` : summarizeItems(o.items),
        units: o.quantity,
        isReturnTrip: Boolean(o.returnOf),
        pickupFrom: o.returnOf ? `A return — ${o.returnOf.customer.fullName}` : o.shop ? o.shop.shopName : (o.warehouse?.name ?? null),
        pickupAddress: o.returnOf
          ? `${o.returnOf.deliveryAddress}${o.returnOf.deliveryParish ? `, ${o.returnOf.deliveryParish}` : ''} → back to ${o.shop?.shopName ?? o.warehouse?.name}`
          : o.pickupLocation
          ? `${o.pickupLocation.name} — ${[o.pickupLocation.addressLine, o.pickupLocation.town].filter(Boolean).join(', ')}, ${o.pickupLocation.parish}`
          : o.shop
            ? `${o.shop.pickupAddress || o.shop.addressLine}, ${o.shop.parish}`
            : o.warehouse
              ? `${o.warehouse.addressLine}, ${o.warehouse.parish}`
              : null,
        // A scheduled pickup: when to be there.
        pickupWindowStart: o.pickupWindowStart,
        pickupWindowEnd: o.pickupWindowEnd,
        // Where it's going, roughly: the exact address comes with the job.
        deliveryParish: o.deliveryParish,
        distanceKm: o.deliveryDistanceKm,
        weightLb: o.deliveryWeightLb,
        longestSideIn: o.packageLongestSideIn,
        needsRefrigeration: o.needsRefrigeration,
        driverFeeJmd: o.driverFeeJmd,
        placedAt: o.createdAt,
        // Shown, not hidden: a driver should see why a job isn't theirs.
        canTake: problem === null,
        cantTakeReason: problem,
      });
    }
    res.json({ jobs: jobs.slice(0, JOB_BOARD_LIMIT) });
  } catch (err) {
    next(err);
  }
});

/** The checks before a driver may be given a job: approved, accepted by its business, vehicle fits. */
async function assertCanTake(driverUserId: string, order: Order) {
  if (order.deliveryMethod !== 'ISLEDASH') throw new HttpError(409, 'This order isn’t going out with IsleDash');
  if (order.status !== 'READY_FOR_PICKUP' || order.driverId) throw new HttpError(409, 'This job has already been taken');
  if (!(await isAcceptedByOrderSeller(driverUserId, order))) {
    throw new HttpError(403, "This driver isn't one of the business's accepted drivers");
  }
  const problem = await driverFitProblem(driverUserId, needsOfOrder(order));
  if (problem) throw new HttpError(409, `The vehicle can't take this delivery: ${problem}`);
}

// A driver takes a job from the board (or from an offer, without the socket).
// First come, first served — claimJobForDriver decides a race.
dispatchRouter.post('/orders/:id/accept', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    if (!(await isEligibleDriver(req.user!))) throw new HttpError(403, 'Your driver account is not approved for deliveries yet');
    if (!(await isDriverOnline(req.user!.sub))) throw new HttpError(409, `${OFFLINE_MESSAGE}. Go online, then take the job.`);
    const order = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!order) throw new HttpError(404, 'Order not found');
    await assertCanTake(req.user!.sub, order);
    const claimed = await claimJobForDriver(getSocketServer(), order.id, req.user!.sub, 'Accepted by the driver — on the way to collect it', { pickedUp: false });
    if (!claimed) throw new HttpError(409, 'Another driver just took this job');
    notifyOrderUpdate(order, 'ORDER_DRIVER_ASSIGNED', { driverId: req.user!.sub });
    res.json(toOrderDto(await prisma.order.findUniqueOrThrow({ where: { id: order.id } }), 'DRIVER'));
  } catch (err) {
    next(err);
  }
});

const assignSchema = z.object({ driverId: z.string().uuid() });

// IsleVendor assigns a job to a particular driver by hand — the same checks
// as a driver taking it themselves. Audited.
dispatchRouter.post('/orders/:id/assign', requireAuth, requireRole(UserRole.ADMIN), async (req, res, next) => {
  try {
    const { driverId } = assignSchema.parse(req.body);
    const order = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!order) throw new HttpError(404, 'Order not found');
    const driver = await prisma.user.findUnique({ where: { id: driverId }, select: { role: true } });
    if (!driver || !(await isEligibleDriver({ sub: driverId, role: driver.role } as AuthTokenPayload))) {
      throw new HttpError(400, 'That person isn’t an approved IsleDash driver');
    }
    await assertCanTake(driverId, order);
    const claimed = await claimJobForDriver(getSocketServer(), order.id, driverId, 'Assigned to a driver by IsleVendor', { pickedUp: false });
    if (!claimed) throw new HttpError(409, 'Another driver just took this job');
    await recordAuditEvent(req, { action: 'dispatch.driver_assigned', targetType: 'order', targetId: order.id, metadata: { driverId } });
    try {
      getSocketServer().to(`driver_${driverId}`).emit('JOB_ASSIGNED', { orderId: order.id, byAdmin: true });
    } catch {
      // No socket server — the driver sees it in their deliveries.
    }
    notifyOrderUpdate(order, 'ORDER_DRIVER_ASSIGNED', { driverId });
    res.json(await prisma.order.findUniqueOrThrow({ where: { id: order.id } }));
  } catch (err) {
    next(err);
  }
});

export const PROGRESS = {
  EN_ROUTE_TO_PICKUP: { from: 'READY_FOR_PICKUP', note: 'Driver on the way to collect it' },
  ARRIVED_AT_PICKUP: { from: 'READY_FOR_PICKUP', note: 'Driver at the pickup' },
  OUT_FOR_DELIVERY: { from: 'PICKED_UP', note: 'Out for delivery' },
  ARRIVING: { from: 'PICKED_UP', note: 'Driver arriving' },
  ARRIVED_AT_CUSTOMER: { from: 'PICKED_UP', note: 'Driver at the door' },
} as const;
export const PROGRESS_STAGES = ['EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'OUT_FOR_DELIVERY', 'ARRIVING', 'ARRIVED_AT_CUSTOMER'] as const;
const progressSchema = z.object({ stage: z.enum(PROGRESS_STAGES) });

// The driver's progress between the statuses that move money: on the way to
// the seller, out for delivery, arriving. Goes on the tracking timeline and
// to the seller and customer live; the status itself doesn't change.
dispatchRouter.post('/orders/:id/progress', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const { stage } = progressSchema.parse(req.body);
    const order = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!order) throw new HttpError(404, 'Order not found');
    if (order.driverId !== req.user!.sub) throw new HttpError(403, 'You are not assigned to this order');
    const step = PROGRESS[stage];
    if (order.status !== step.from) throw new HttpError(409, `Not now — this order is ${order.status.replaceAll('_', ' ').toLowerCase()}`);
    await logTrackingEvent(prisma, order.id, order.status, { note: step.note, postedBy: req.user!.sub });
    notifyOrderUpdate(order, 'ORDER_TRACKING_UPDATE', { stage, note: step.note });
    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

const FAILURE_LABELS = {
  CUSTOMER_UNAVAILABLE: 'The customer wasn’t available',
  WRONG_ADDRESS: 'The address was wrong or couldn’t be found',
  REFUSED: 'The customer refused the delivery',
  UNSAFE_LOCATION: 'The location wasn’t safe',
  DAMAGED: 'The package was damaged',
  OTHER: 'Another problem',
} as const;
const failedSchema = z
  .object({
    reason: z.enum(['CUSTOMER_UNAVAILABLE', 'WRONG_ADDRESS', 'REFUSED', 'UNSAFE_LOCATION', 'DAMAGED', 'OTHER']),
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.reason !== 'OTHER' || (v.note && v.note.length > 0), { message: 'Say what went wrong', path: ['note'] });

// A delivery that couldn't be made: the IsleDash driver on it (once picked
// up), or the business on its own delivery (once sent out). The money stays
// held — nobody is paid for a delivery that didn't happen. The package goes
// back to the business, which confirms it (POST /orders/:id/returned).
dispatchRouter.post('/orders/:id/failed', requireAuth, requireRole(UserRole.DRIVER, UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const { reason, note } = failedSchema.parse(req.body);
    const orderId = String(req.params.id);
    let order: Order;
    let from: 'PICKED_UP' | 'READY_FOR_PICKUP';
    if (req.user!.role === UserRole.DRIVER) {
      const found = await prisma.order.findUnique({ where: { id: orderId } });
      if (!found) throw new HttpError(404, 'Order not found');
      if (found.driverId !== req.user!.sub) throw new HttpError(403, 'You are not assigned to this order');
      order = found;
      from = 'PICKED_UP';
    } else {
      order = await loadOrderForSeller(orderId, req.user!);
      if (order.deliveryMethod !== 'SELLER_DELIVERY') {
        throw new HttpError(409, order.deliveryMethod === 'ISLEDASH' ? 'The IsleDash driver reports a failed delivery' : 'A pickup order isn’t delivered');
      }
      from = 'READY_FOR_PICKUP';
    }

    const updated = await prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({
        where: { id: order.id, status: from },
        data: { status: 'DELIVERY_FAILED', deliveryFailureReason: reason, deliveryFailureNote: note || null, deliveryFailedAt: new Date(), deliveryAttempts: { increment: 1 } },
      });
      if (moved.count === 0) throw new HttpError(409, `This delivery can't be marked failed (status: ${order.status.replaceAll('_', ' ')})`);
      await movePackages(tx, order.id, ['PICKED_UP', 'DELIVERY_SCAN_VERIFIED', 'READY_FOR_PICKUP', 'LABEL_GENERATED'], 'DELIVERY_FAILED');
      await logTrackingEvent(tx, order.id, 'DELIVERY_FAILED', { note: `Delivery failed: ${FAILURE_LABELS[reason]}${note ? ` — ${note}` : ''}`, postedBy: req.user!.sub });
      return tx.order.findUniqueOrThrow({ where: { id: order.id } });
    });
    notifyOrderUpdate(updated, 'ORDER_DELIVERY_FAILED', { reason, note: note ?? null });
    res.json(req.user!.role === UserRole.DRIVER ? toOrderDto(updated, 'DRIVER') : updated);
  } catch (err) {
    next(err);
  }
});

const returnedSchema = z.object({
  // Put the items back in stock (the package came back unopened).
  restock: z.boolean().default(false),
  note: z.string().trim().max(500).optional(),
});

// The business has its package back after a failed delivery. Optionally
// restocks the items. Money is unchanged: a refund is the business's or
// IsleVendor's call, through the existing refund.
dispatchRouter.post('/orders/:id/returned', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const { restock, note } = returnedSchema.parse(req.body ?? {});
    const existing = await loadOrderForSeller(String(req.params.id), req.user!);
    const updated = await prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({
        where: { id: existing.id, status: 'DELIVERY_FAILED' },
        // IsleDash: the vendor now settles the driver's pay (lib/settlement routes).
        data: { status: 'RETURNED', returnedAt: new Date(), ...(existing.deliveryMethod === 'ISLEDASH' && existing.driverId && { failedSettlement: 'PENDING_VENDOR' }) },
      });
      if (moved.count) await movePackages(tx, existing.id, ['DELIVERY_FAILED'], 'RETURNED');
      if (moved.count === 0) throw new HttpError(409, `Only a failed delivery can be marked returned (status: ${existing.status.replaceAll('_', ' ')})`);
      if (restock) {
        const items = await tx.orderItem.findMany({ where: { orderId: existing.id }, include: { storeListing: { select: { masterProductId: true } } } });
        for (const item of items) {
          if (item.shopProductId) await tx.shopProduct.updateMany({ where: { id: item.shopProductId }, data: { stockQuantity: { increment: item.quantity } } });
          else if (item.storeListing) await tx.masterProduct.updateMany({ where: { id: item.storeListing.masterProductId }, data: { stockQuantity: { increment: item.quantity } } });
        }
      }
      const what = `Returned to the seller${restock ? ' and put back in stock' : ''}`;
      await logTrackingEvent(tx, existing.id, 'RETURNED', { note: note ? `${what} — ${note}` : what, postedBy: req.user!.sub });
      return tx.order.findUniqueOrThrow({ where: { id: existing.id } });
    });
    notifyOrderUpdate(updated, 'ORDER_RETURNED', {});
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

const courierSchema = z.object({
  courierName: z.string().trim().min(1).max(100),
  trackingNumber: z.string().trim().max(100).nullish(),
  trackingUrl: z
    .string()
    .trim()
    .url()
    .max(500)
    .refine((u) => /^https?:\/\//i.test(u), { message: 'Use a web link (https://…)' })
    .nullish(),
  // What the business paid the courier, for its shipping report.
  courierCostJmd: z.number().min(0).max(1_000_000).nullish(),
  // One of the business's saved couriers (lib/logistics.ts): fills the
  // tracking link from its pattern when none is given.
  courierProviderId: z.string().uuid().nullish(),
});

// The business's own delivery, sent with an outside courier: who, and how
// to track it. Shown to the customer.
dispatchRouter.put('/orders/:id/courier', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = courierSchema.parse(req.body);
    const existing = await loadOrderForSeller(String(req.params.id), req.user!);
    if (existing.deliveryMethod !== 'SELLER_DELIVERY') throw new HttpError(409, 'Courier details are for orders you deliver yourself');
    if (!['PACKING', 'READY_FOR_PICKUP', 'DELIVERED', 'DELIVERY_FAILED', 'RETURNED'].includes(existing.status)) {
      throw new HttpError(409, `Courier details can't be changed now (status: ${existing.status.replaceAll('_', ' ')})`);
    }
    const provider = input.courierProviderId
      ? await prisma.courierProvider.findFirst({ where: { id: input.courierProviderId, ...ownerWhere(orderOwner(existing)) } })
      : null;
    if (input.courierProviderId && !provider) throw new HttpError(400, 'That courier isn’t one of yours');
    const updated = await prisma.$transaction(async (tx) => {
      const order = await tx.order.update({
        where: { id: existing.id },
        data: {
          courierName: input.courierName,
          courierProviderId: provider?.id ?? null,
          trackingNumber: input.trackingNumber || null,
          trackingUrl: input.trackingUrl || (provider ? trackingUrlFor(provider, input.trackingNumber) : null),
          ...(input.courierCostJmd !== undefined ? { courierCostJmd: input.courierCostJmd } : {}),
        },
      });
      await logTrackingEvent(tx, existing.id, existing.status, {
        note: `Sent with ${input.courierName}${input.trackingNumber ? ` — tracking ${input.trackingNumber}` : ''}`,
        postedBy: req.user!.sub,
      });
      return order;
    });
    notifyOrderUpdate(updated, 'ORDER_TRACKING_UPDATE', { courierName: updated.courierName, trackingNumber: updated.trackingNumber });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});


// For an admin assigning a job by hand: the drivers its business has
// accepted, whether each is approved, online, and has a vehicle that fits.
dispatchRouter.get('/orders/:id/candidates', requireAuth, requireRole(UserRole.ADMIN), async (req, res, next) => {
  try {
    const order = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!order) throw new HttpError(404, 'Order not found');
    const applications = await prisma.deliveryApplication.findMany({
      where: { ...sellerOf(order), status: 'APPROVED' },
      include: { driver: { select: { userId: true, isOnline: true, isKycApproved: true, applicantStatus: true, suspendedAt: true, vehicleType: true, user: { select: { fullName: true, phoneNumber: true } } } } },
    });
    const candidates = [];
    for (const a of applications) {
      const d = a.driver;
      const approved = d.isKycApproved && d.applicantStatus !== 'REJECTED' && !d.suspendedAt;
      const problem = approved ? await driverFitProblem(d.userId, needsOfOrder(order)) : d.suspendedAt ? 'Suspended by IsleVendor' : 'Not approved for deliveries';
      candidates.push({ driverId: d.userId, name: d.user.fullName, phone: d.user.phoneNumber, vehicleType: d.vehicleType, isOnline: d.isOnline, canTake: problem === null, reason: problem });
    }
    candidates.sort((x, y) => Number(y.canTake) - Number(x.canTake) || Number(y.isOnline) - Number(x.isOnline));
    res.json({ candidates });
  } catch (err) {
    next(err);
  }
});

// ─── Rescheduling and cancelling a pickup ────────────────────────────────

const reschedulePickupSchema = pickupScheduleSchema;

// PUT /api/dispatch/orders/:id/pickup — change where or when a ready
// IsleDash order is collected, before any package is scanned. A window
// moved later holds the offer again; a driver already on it is told.
dispatchRouter.put('/orders/:id/pickup', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const schedule = reschedulePickupSchema.parse(req.body ?? {});
    const existing = await loadOrderForSeller(String(req.params.id), req.user!);
    if (existing.deliveryMethod !== 'ISLEDASH' || existing.status !== 'READY_FOR_PICKUP') throw new HttpError(409, 'Only an IsleDash order waiting for pickup can be rescheduled');
    if (await prisma.orderPackage.count({ where: { orderId: existing.id, status: 'PICKUP_SCAN_VERIFIED' } })) throw new HttpError(409, 'The driver has started collecting the packages');
    await assertLocationOf(schedule.pickupLocationId, orderOwner(existing));
    const data = {
      ...scheduleData(schedule),
      ...(schedule.pickupLocationId !== undefined && { pickupLocationId: schedule.pickupLocationId }),
    };
    const later = schedule.when === 'SCHEDULED' && waitsForWindow({ pickupWindowStart: schedule.windowStart! });
    const order = await prisma.$transaction(async (tx) => {
      const o = await tx.order.update({ where: { id: existing.id }, data: { ...data, ...(later && !existing.driverId && { pickupOfferedAt: null }) } });
      const note = schedule.when === 'SCHEDULED' ? `Pickup rescheduled to ${windowText(schedule.windowStart!, schedule.windowEnd!)}` : 'Pickup details changed — ready now';
      await logTrackingEvent(tx, o.id, o.status, { note, postedBy: req.user!.sub });
      return o;
    });
    if (order.driverId) getSocketServer().to(`driver_${order.driverId}`).emit('PICKUP_RESCHEDULED', { orderId: order.id, pickupWindowStart: order.pickupWindowStart, pickupWindowEnd: order.pickupWindowEnd });
    const offer = !order.driverId && !later && !order.pickupOfferedAt ? await offerReadyOrder(order) : null;
    res.json({ order, ...(offer ?? {}) });
  } catch (err) {
    next(err);
  }
});

// POST /api/dispatch/orders/:id/cancel-pickup — the business takes a ready
// IsleDash order back to packing (not ready after all, the wrong box…)
// before any package is scanned. A driver already on it is released.
dispatchRouter.post('/orders/:id/cancel-pickup', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const existing = await loadOrderForSeller(String(req.params.id), req.user!);
    if (existing.deliveryMethod !== 'ISLEDASH' || existing.status !== 'READY_FOR_PICKUP') throw new HttpError(409, 'Only an IsleDash order waiting for pickup can be taken back');
    if (await prisma.orderPackage.count({ where: { orderId: existing.id, status: 'PICKUP_SCAN_VERIFIED' } })) throw new HttpError(409, 'The driver has started collecting the packages');
    await prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({
        where: { id: existing.id, status: 'READY_FOR_PICKUP' },
        data: { status: 'PACKING', driverId: null, pickupOfferedAt: null, pickupWindowStart: null, pickupWindowEnd: null },
      });
      if (!moved.count) throw new HttpError(409, 'This order just changed — reload');
      await movePackages(tx, existing.id, ['READY_FOR_PICKUP'], 'LABEL_GENERATED');
      await logTrackingEvent(tx, existing.id, 'PACKING', { note: 'Pickup cancelled by the seller — back to packing', postedBy: req.user!.sub });
    });
    if (existing.driverId) getSocketServer().to(`driver_${existing.driverId}`).emit('JOB_CANCELLED', { orderId: existing.id });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/dispatch/orders/:id/courier-quotes — what each of the business's
// active couriers would charge for this order, from their saved rates.
dispatchRouter.get('/orders/:id/courier-quotes', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const order = await loadOrderForSeller(String(req.params.id), req.user!);
    const couriers = await prisma.courierProvider.findMany({ where: { ...ownerWhere(orderOwner(order)), isActive: true }, orderBy: [{ isDefault: 'desc' }, { companyName: 'asc' }] });
    const weightLb = order.packedWeightLb ?? order.deliveryWeightLb;
    const job = {
      weightLb: weightLb === null ? null : Number(weightLb),
      distanceKm: order.deliveryDistanceKm === null ? null : Number(order.deliveryDistanceKm),
      parish: order.deliveryParish,
      longestSideIn: order.packageLongestSideIn === null ? null : Number(order.packageLongestSideIn),
    };
    res.json({
      quotes: couriers.map((c) => ({ courierProviderId: c.id, companyName: c.companyName, isDefault: c.isDefault, deliveryTime: c.deliveryTime, hasTrackingLink: Boolean(c.trackingUrlTemplate), ...courierQuote(c, job) })),
    });
  } catch (err) {
    next(err);
  }
});
