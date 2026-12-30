import { Router, type Request, type Response, type NextFunction, type RequestHandler } from 'express';
import { z } from 'zod';
import { UserRole } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { assertOrderAccess, toOrderDto } from '../../lib/orderAccess.js';
import { logTrackingEvent } from '../../lib/tracking.js';
import { packageView } from '../../lib/packages.js';
import { pickupPointOf } from '../../lib/logistics.js';
import { getSocketServer } from '../../lib/socket.js';
import { DRIVER_GEO_KEY, redis } from '../../lib/redis.js';
import { dispatchRouter, notifyOrderUpdate, PROGRESS, PROGRESS_STAGES } from '../dispatch/dispatch.routes.js';
import { mayScan, packagesRouter, performScan, scanSchema } from '../packages/packages.routes.js';
import { settlementRouter } from '../settlement/settlement.routes.js';
import { driversRouter } from '../drivers/drivers.routes.js';
import { ledgerRouter } from '../ledger/ledger.routes.js';
import { driverApiSpec } from './openapi.js';
import { driverSelfRouter } from './driverSelf.js';
import { vendorContact } from '../../lib/deliveryCode.js';

// The IsleDash driver app's API (/api/driver), as the epic lists it
// (story 51). Most endpoints are the website's own, under the names the app
// uses — the same checks, the same records — so the app and the website
// can't drift apart. New here: one delivery's full detail, declining a job,
// a location update over HTTP, and offline sync. The contract is
// GET /api/driver/openapi.json (./openapi.ts).
export const driverApiRouter = Router();

/** Hands the request to another router under the path the website uses. */
function forward(router: RequestHandler, path: (req: Request) => string, body?: (req: Request) => unknown): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    req.url = path(req);
    if (body) req.body = body(req);
    router(req, res, next);
  };
}
const id = (req: Request) => encodeURIComponent(String(req.params.id));

// ─── Deliveries ──────────────────────────────────────────────────────────

driverApiRouter.get('/deliveries/available', forward(dispatchRouter, () => '/jobs'));
driverApiRouter.get('/deliveries/assigned', forward(driversRouter, () => '/me/deliveries'));
driverApiRouter.post('/deliveries/:id/accept', forward(dispatchRouter, (r) => `/orders/${id(r)}/accept`));

// GET /api/driver/deliveries/:id — one delivery the driver has: who and
// where, where to collect, each package, and where it stands. No money split
// beyond the driver's own fee; never the customer's code.
driverApiRouter.get('/deliveries/:id', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const { order, access } = await assertOrderAccess(String(req.params.id), req.user!);
    if (access !== 'DRIVER') throw new HttpError(404, 'Order not found');
    const [packages, customer, pickup] = await Promise.all([
      prisma.orderPackage.findMany({ where: { orderId: order.id, status: { not: 'CANCELLED' } }, orderBy: { sequence: 'asc' } }),
      prisma.user.findUnique({ where: { id: order.customerId }, select: { fullName: true, phoneNumber: true } }),
      pickupPointOf(order),
    ]);
    res.json({
      ...toOrderDto(order, 'DRIVER'),
      isReturnTrip: Boolean(order.returnOfOrderId),
      isExpress: order.isExpress,
      customer,
      pickup,
      pickupWindow: order.pickupWindowStart ? { start: order.pickupWindowStart, end: order.pickupWindowEnd } : null,
      packages: packages.map((p) => packageView(p, 'DRIVER')),
      deliveryCode: { required: order.deliveryCodeVersion > 0, verified: Boolean(order.deliveryCodeVerifiedAt), locked: Boolean(order.deliveryCodeLockedAt) },
      // Who to call when the code locks: they reset it.
      vendor: await vendorContact(order),
      deliveryAttempts: order.deliveryAttempts,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/driver/deliveries/:id/decline — the driver gives back a job
// they accepted, before collecting anything. It goes back to the board for
// the business's other drivers; the business sees it on the timeline.
driverApiRouter.post('/deliveries/:id/decline', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const orderId = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new HttpError(404, 'Order not found');
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw new HttpError(404, 'Order not found');
    // An offer the driver never took: nothing to give back.
    if (order.driverId !== req.user!.sub) return res.status(204).end();
    if (order.status !== 'READY_FOR_PICKUP') throw new HttpError(409, 'You’ve already collected this — report a failed delivery instead');
    if (await prisma.orderPackage.count({ where: { orderId, status: 'PICKUP_SCAN_VERIFIED' } })) throw new HttpError(409, 'You’ve started scanning these packages');
    await prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({ where: { id: orderId, driverId: req.user!.sub, status: 'READY_FOR_PICKUP' }, data: { driverId: null, pickupOfferedAt: null } });
      if (!moved.count) throw new HttpError(409, 'This job just changed');
      await logTrackingEvent(tx, orderId, 'READY_FOR_PICKUP', { note: 'The driver gave the job back — it’s open to your other drivers', postedBy: req.user!.sub });
    });
    notifyOrderUpdate(order, 'ORDER_TRACKING_UPDATE', { note: 'Driver gave the job back' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

const stage = (s: (typeof PROGRESS_STAGES)[number]) => () => ({ stage: s });
driverApiRouter.post('/deliveries/:id/pickup/arrive', forward(dispatchRouter, (r) => `/orders/${id(r)}/progress`, stage('ARRIVED_AT_PICKUP')));
driverApiRouter.post('/deliveries/:id/pickup/scan', forward(packagesRouter, () => '/dispatch/scan'));
driverApiRouter.post('/deliveries/:id/pickup/confirm', forward(packagesRouter, (r) => `/dispatch/orders/${id(r)}/confirm-pickup`));
driverApiRouter.post('/deliveries/:id/progress', forward(dispatchRouter, (r) => `/orders/${id(r)}/progress`));
driverApiRouter.post('/deliveries/:id/delivery/arrive', forward(dispatchRouter, (r) => `/orders/${id(r)}/progress`, stage('ARRIVED_AT_CUSTOMER')));
driverApiRouter.post('/deliveries/:id/delivery/scan', forward(packagesRouter, () => '/dispatch/scan'));
driverApiRouter.post('/deliveries/:id/recipient/verify', forward(packagesRouter, (r) => `/dispatch/orders/${id(r)}/verify-code`));
// The signature is given with the completion: one step, so a delivery is
// never left signed but not completed.
driverApiRouter.post('/deliveries/:id/proof/signature', forward(packagesRouter, (r) => `/dispatch/orders/${id(r)}/complete-delivery`));
driverApiRouter.post('/deliveries/:id/complete', forward(packagesRouter, (r) => `/dispatch/orders/${id(r)}/complete-delivery`));
driverApiRouter.post('/deliveries/:id/proof/photo', requireAuth, (_req, res) => {
  res.status(410).json({ error: 'IsleVendor’s proof of delivery is the customer’s code and their signature — no photo is taken' });
});
driverApiRouter.post('/deliveries/:id/failed', forward(dispatchRouter, (r) => `/orders/${id(r)}/failed`));
driverApiRouter.post('/deliveries/:id/retry', forward(settlementRouter, (r) => `/dispatch/orders/${id(r)}/retry`));
driverApiRouter.post('/packages/:id/exception', forward(packagesRouter, (r) => `/dispatch/packages/${id(r)}/exception`));
driverApiRouter.post('/deliveries/:id/return/collect', forward(settlementRouter, (r) => `/dispatch/orders/${id(r)}/collect-return`));
driverApiRouter.post('/deliveries/:id/return/collect-failed', forward(settlementRouter, (r) => `/dispatch/orders/${id(r)}/collect-failed`));

// ─── Location ────────────────────────────────────────────────────────────

const locationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

/** The driver's last known position: what matching and live tracking use. */
async function setLocation(driverId: string, lat: number, lng: number) {
  await redis.geoadd(DRIVER_GEO_KEY, lng, lat, driverId);
  await prisma.$executeRaw`UPDATE driver_profiles SET current_location = ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326) WHERE user_id = ${driverId}::uuid`;
}

// POST /api/driver/location (and …/deliveries/:id/location) — the app's
// position, when it isn't on the socket. Only while the driver is online or
// has a delivery: GPS is for delivery work, not tracking people.
const postLocation: RequestHandler = async (req, res, next) => {
  try {
    const { latitude, longitude } = locationSchema.parse(req.body ?? {});
    const driverId = req.user!.sub;
    const profile = await prisma.driverProfile.findUnique({ where: { userId: driverId }, select: { isOnline: true } });
    const working = profile?.isOnline || (await prisma.order.count({ where: { driverId, status: { in: ['READY_FOR_PICKUP', 'PICKED_UP'] } } })) > 0;
    if (!working) throw new HttpError(409, 'Go online, or take a delivery, to share your location');
    await setLocation(driverId, latitude, longitude);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
};
driverApiRouter.post('/location', requireAuth, requireRole(UserRole.DRIVER), postLocation);
driverApiRouter.post('/deliveries/:id/location', requireAuth, requireRole(UserRole.DRIVER), postLocation);

// ─── Money ───────────────────────────────────────────────────────────────

driverApiRouter.get('/earnings', forward(ledgerRouter, () => '/accounts/me'));
driverApiRouter.get('/transactions', forward(ledgerRouter, () => '/transactions/me'));
driverApiRouter.get('/withdrawals', forward(ledgerRouter, () => '/payouts/me'));
driverApiRouter.post('/withdrawals', forward(ledgerRouter, () => '/withdraw'));

// ─── The driver: home figures, history, receipts, notifications, vehicle ─

driverApiRouter.use(driverSelfRouter);
driverApiRouter.get('/vehicle', forward(driversRouter, () => '/me/vehicle'));
driverApiRouter.put('/vehicle', forward(driversRouter, () => '/me/vehicle'));
driverApiRouter.get('/document-alerts', forward(driversRouter, () => '/me/document-alerts'));

// ─── Offline sync ────────────────────────────────────────────────────────

const MAX_EVENTS = 100;
const syncEventSchema = z.object({
  clientEventId: z.string().trim().min(8).max(100),
  type: z.string().trim().min(1).max(40),
  occurredAt: z.coerce.date(),
  orderId: z.string().uuid().optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
});
const syncSchema = z.object({ events: z.array(syncEventSchema).min(1).max(MAX_EVENTS) });

// What can't be done from a queue: anything that finishes a delivery or
// moves money has to be done online, with the server's answer in hand.
const ONLINE_ONLY = new Set(['CONFIRM_PICKUP', 'VERIFY_CODE', 'COMPLETE', 'SIGNATURE', 'FAILED', 'RETRY', 'COLLECT_RETURN', 'ACCEPT', 'WITHDRAW']);

type SyncResult = { clientEventId: string; status: 'APPLIED' | 'DUPLICATE' | 'REJECTED'; error?: string; data?: unknown };

async function applyEvent(driverId: string, e: z.infer<typeof syncEventSchema>): Promise<Omit<SyncResult, 'clientEventId'>> {
  const now = Date.now();
  if (e.occurredAt.getTime() > now + 5 * 60_000) return { status: 'REJECTED', error: 'This event is dated in the future — check the phone’s clock' };
  if (e.occurredAt.getTime() < now - 7 * 24 * 3600_000) return { status: 'REJECTED', error: 'This event is more than 7 days old' };
  if (ONLINE_ONLY.has(e.type)) return { status: 'REJECTED', error: `${e.type} has to be done online` };

  switch (e.type) {
    case 'SCAN': {
      const input = scanSchema.safeParse({ ...e.payload, clientEventId: e.clientEventId, scannedAt: e.occurredAt });
      if (!input.success) return { status: 'REJECTED', error: input.error.issues[0]?.message ?? 'Invalid scan' };
      const { status, body } = await performScan(driverId, input.data);
      if (status >= 400) return { status: 'REJECTED', error: String(body.error ?? 'Scan rejected') };
      return { status: body.result === 'DUPLICATE' ? 'DUPLICATE' : 'APPLIED', data: { scanType: body.scanType, package: body.package, progress: body.progress } };
    }
    case 'LOCATION': {
      const loc = locationSchema.safeParse(e.payload);
      if (!loc.success) return { status: 'REJECTED', error: 'Invalid location' };
      // Only the newest position matters; an old one replayed late is skipped.
      if (e.occurredAt.getTime() < now - 10 * 60_000) return { status: 'APPLIED', data: { skipped: 'stale' } };
      await setLocation(driverId, loc.data.latitude, loc.data.longitude);
      return { status: 'APPLIED' };
    }
    case 'NOTE':
    case 'PROGRESS': {
      if (!e.orderId) return { status: 'REJECTED', error: 'Say which delivery' };
      const order = await prisma.order.findUnique({ where: { id: e.orderId } });
      if (!order || order.driverId !== driverId) return { status: 'REJECTED', error: 'That delivery isn’t yours' };
      if (e.type === 'NOTE') {
        const note = z.string().trim().min(1).max(500).safeParse(e.payload.note);
        if (!note.success) return { status: 'REJECTED', error: 'Write the note' };
        await logTrackingEvent(prisma, order.id, order.status, { note: note.data, postedBy: driverId });
        notifyOrderUpdate(order, 'ORDER_TRACKING_UPDATE', { note: note.data });
        return { status: 'APPLIED' };
      }
      const s = z.enum(PROGRESS_STAGES).safeParse(e.payload.stage);
      if (!s.success) return { status: 'REJECTED', error: 'Unknown stage' };
      const step = PROGRESS[s.data];
      // A stage that's out of date by the time it arrives isn't an error.
      if (order.status !== step.from) return { status: 'DUPLICATE', data: { skipped: 'out of date' } };
      await logTrackingEvent(prisma, order.id, order.status, { note: step.note, postedBy: driverId });
      notifyOrderUpdate(order, 'ORDER_TRACKING_UPDATE', { stage: s.data, note: step.note });
      return { status: 'APPLIED' };
    }
    default:
      return { status: 'REJECTED', error: `Unknown event type ${e.type}` };
  }
}

// POST /api/driver/deliveries/sync — events the app queued while offline:
// package scans, positions, notes, progress. Applied oldest first, each
// once (by the app's own event id); each gets its own answer. Nothing that
// completes a delivery or moves money is accepted from a queue.
driverApiRouter.post('/deliveries/sync', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const { events } = syncSchema.parse(req.body ?? {});
    const driverId = req.user!.sub;
    if (!(await mayScan(req.user!))) throw new HttpError(403, 'Your driver account is not approved for deliveries');
    const ids = events.map((e) => e.clientEventId);
    if (new Set(ids).size !== ids.length) throw new HttpError(400, 'Each event once');

    const results: SyncResult[] = [];
    for (const e of [...events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())) {
      const seen = await prisma.driverSyncEvent.findUnique({ where: { actorId_clientEventId: { actorId: driverId, clientEventId: e.clientEventId } } });
      if (seen) {
        results.push({ clientEventId: e.clientEventId, status: 'DUPLICATE', ...(seen.error && { error: seen.error }) });
        continue;
      }
      let outcome: Omit<SyncResult, 'clientEventId'>;
      try {
        outcome = await applyEvent(driverId, e);
      } catch (err) {
        outcome = { status: 'REJECTED', error: err instanceof HttpError ? err.message : 'Couldn’t apply this event' };
      }
      await prisma.driverSyncEvent
        .create({ data: { actorId: driverId, clientEventId: e.clientEventId, type: e.type, orderId: e.orderId ?? null, result: outcome.status, error: outcome.error ?? null, occurredAt: e.occurredAt } })
        .catch((err) => {
          if ((err as { code?: string }).code !== 'P2002') throw err;
        });
      results.push({ clientEventId: e.clientEventId, ...outcome });
    }
    // Back in the order the app sent them.
    results.sort((a, b) => ids.indexOf(a.clientEventId) - ids.indexOf(b.clientEventId));
    try {
      getSocketServer().to(`driver_${driverId}`).emit('SYNC_APPLIED', { count: results.length });
    } catch {
      /* no socket server in scripts */
    }
    res.json({ results });
  } catch (err) {
    next(err);
  }
});

// ─── The contract ────────────────────────────────────────────────────────

driverApiRouter.get('/openapi.json', (_req, res) => res.json(driverApiSpec));
