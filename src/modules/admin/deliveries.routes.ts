import { Router } from 'express';
import { z } from 'zod';
import { Prisma, UserRole } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { logTrackingEvent } from '../../lib/tracking.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { getSocketServer } from '../../lib/socket.js';
import { assertOrderAccess } from '../../lib/orderAccess.js';

// Admin → Deliveries (epic stories 44–45): what's moving right now, the
// drivers (suspend / reactivate), and every return. Overrides need a reason
// and land in the audit log with the before and after.
export const adminDeliveriesRouter = Router();
const adminOnly = [requireAuth, requireRole(UserRole.ADMIN)];

const reasonSchema = z.object({ reason: z.string().trim().min(5, 'Give the reason (at least 5 characters)').max(500) });
const SCANNED = ['PICKUP_SCAN_VERIFIED', 'PICKED_UP', 'DELIVERY_SCAN_VERIFIED', 'DELIVERED'];

// GET /api/admin/deliveries?view=active|failed&q= — IsleDash deliveries in
// motion (waiting for a driver, collected), or failed; newest first.
adminDeliveriesRouter.get('/deliveries', ...adminOnly, async (req, res, next) => {
  try {
    const view = z.enum(['active', 'failed']).default('active').parse(req.query.view || undefined);
    const q = z.string().trim().max(40).optional().parse(req.query.q || undefined);
    const where: Prisma.OrderWhereInput = {
      deliveryMethod: 'ISLEDASH',
      status: view === 'active' ? { in: ['READY_FOR_PICKUP', 'PICKED_UP'] } : { in: ['DELIVERY_FAILED', 'RETURNED'] },
      ...(view === 'failed' && { OR: [{ failedSettlement: null }, { failedSettlement: { in: ['PENDING_VENDOR', 'DISPUTED'] } }] }),
      ...(q && { OR: [{ shipmentNumber: { contains: q.toUpperCase() } }, { driver: { fullName: { contains: q, mode: 'insensitive' } } }, { customer: { fullName: { contains: q, mode: 'insensitive' } } }] }),
    };
    const orders = await prisma.order.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        status: true,
        shipmentNumber: true,
        isExpress: true,
        returnOfOrderId: true,
        createdAt: true,
        pickupWindowStart: true,
        pickupWindowEnd: true,
        pickupOfferedAt: true,
        deliveryParish: true,
        deliveryAttempts: true,
        deliveryFailureReason: true,
        failedSettlement: true,
        deliveryCodeAttempts: true,
        deliveryCodeLockedAt: true,
        deliveryCodeVerifiedAt: true,
        driver: { select: { id: true, fullName: true, phoneNumber: true } },
        customer: { select: { fullName: true } },
        shop: { select: { shopName: true } },
        warehouse: { select: { name: true } },
        packages: { where: { status: { not: 'CANCELLED' } }, select: { status: true } },
        trackingEvents: { orderBy: { createdAt: 'desc' }, take: 1, select: { note: true, createdAt: true } },
      },
    });
    res.json({
      orders: orders.map(({ packages, trackingEvents, ...o }) => ({
        ...o,
        packageCount: packages.length,
        packagesScanned: packages.filter((p) => SCANNED.includes(p.status)).length,
        lastEvent: trackingEvents[0] ?? null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/orders/:id/unassign — takes a job off a driver before
// they've collected anything (no-show, wrong vehicle…), back to the board.
adminDeliveriesRouter.post('/orders/:id/unassign', ...adminOnly, async (req, res, next) => {
  try {
    const { reason } = reasonSchema.parse(req.body ?? {});
    const { order } = await assertOrderAccess(String(req.params.id), req.user!);
    if (!order.driverId || order.status !== 'READY_FOR_PICKUP') throw new HttpError(409, 'Only a job a driver has but hasn’t collected can be taken off them');
    if (await prisma.orderPackage.count({ where: { orderId: order.id, status: 'PICKUP_SCAN_VERIFIED' } })) throw new HttpError(409, 'The driver has started scanning the packages');
    await prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({ where: { id: order.id, driverId: order.driverId, status: 'READY_FOR_PICKUP' }, data: { driverId: null, pickupOfferedAt: null } });
      if (!moved.count) throw new HttpError(409, 'This job just changed');
      await logTrackingEvent(tx, order.id, 'READY_FOR_PICKUP', { note: 'IsleVendor took the job off the driver — open to other drivers', postedBy: req.user!.sub });
      await recordAuditEvent(req, { action: 'dispatch.driver_unassigned', targetType: 'Order', targetId: order.id, metadata: { reason, previousDriverId: order.driverId } }, tx);
    });
    getSocketServer().to(`driver_${order.driverId}`).emit('JOB_CANCELLED', { orderId: order.id });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/returns?status= — every return request, newest first.
adminDeliveriesRouter.get('/returns', ...adminOnly, async (req, res, next) => {
  try {
    const status = z.enum(['REQUESTED', 'APPROVED', 'DECLINED', 'RECEIVED', 'CANCELLED']).optional().parse(req.query.status || undefined);
    const returns = await prisma.returnRequest.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        customer: { select: { fullName: true } },
        order: { select: { id: true, shipmentNumber: true, totalPaidJmd: true, shop: { select: { shopName: true } }, warehouse: { select: { name: true } }, returnTrips: { select: { id: true, status: true }, orderBy: { createdAt: 'desc' }, take: 1 } } },
      },
    });
    res.json({ returns });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/drivers?q=&status=active|suspended — drivers with what
// they're doing: online, deliveries in hand, delivered, suspension.
adminDeliveriesRouter.get('/drivers', ...adminOnly, async (req, res, next) => {
  try {
    const q = z.string().trim().max(60).optional().parse(req.query.q || undefined);
    const status = z.enum(['active', 'suspended']).optional().parse(req.query.status || undefined);
    const profiles = await prisma.driverProfile.findMany({
      where: {
        ...(status === 'suspended' ? { suspendedAt: { not: null } } : status === 'active' ? { suspendedAt: null } : {}),
        ...(q && { user: { OR: [{ fullName: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }, { phoneNumber: { contains: q } }] } }),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        userId: true,
        referenceId: true,
        applicantStatus: true,
        isKycApproved: true,
        isOnline: true,
        vehicleType: true,
        licensePlate: true,
        suspendedAt: true,
        suspendedReason: true,
        user: { select: { fullName: true, email: true, phoneNumber: true } },
      },
    });
    const ids = profiles.map((p) => p.userId);
    const [inHand, delivered] = await Promise.all([
      prisma.order.groupBy({ by: ['driverId'], where: { driverId: { in: ids }, status: { in: ['READY_FOR_PICKUP', 'PICKED_UP', 'DELIVERY_FAILED'] } }, _count: true }),
      prisma.order.groupBy({ by: ['driverId'], where: { driverId: { in: ids }, status: 'DELIVERED' }, _count: true }),
    ]);
    const count = (rows: { driverId: string | null; _count: number }[], id: string) => rows.find((r) => r.driverId === id)?._count ?? 0;
    res.json({ drivers: profiles.map((p) => ({ ...p, deliveriesInHand: count(inHand, p.userId), delivered: count(delivered, p.userId) })) });
  } catch (err) {
    next(err);
  }
});

async function loadDriver(userId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new HttpError(404, 'Driver not found');
  const profile = await prisma.driverProfile.findUnique({ where: { userId } });
  if (!profile) throw new HttpError(404, 'Driver not found');
  return profile;
}

// POST /api/admin/drivers/:userId/suspend — no new jobs; jobs not yet
// collected go back to the board. Deliveries already in hand can be
// finished, so no customer's parcel is left stranded.
adminDeliveriesRouter.post('/drivers/:userId/suspend', ...adminOnly, async (req, res, next) => {
  try {
    const { reason } = reasonSchema.parse(req.body ?? {});
    const profile = await loadDriver(String(req.params.userId));
    if (profile.suspendedAt) throw new HttpError(409, 'Already suspended');
    const released = await prisma.$transaction(async (tx) => {
      await tx.driverProfile.update({ where: { userId: profile.userId }, data: { suspendedAt: new Date(), suspendedReason: reason, suspendedBy: req.user!.sub, isOnline: false } });
      const waiting = await tx.order.findMany({ where: { driverId: profile.userId, status: 'READY_FOR_PICKUP', packages: { none: { status: 'PICKUP_SCAN_VERIFIED' } } }, select: { id: true } });
      for (const o of waiting) {
        await tx.order.update({ where: { id: o.id }, data: { driverId: null, pickupOfferedAt: null } });
        await logTrackingEvent(tx, o.id, 'READY_FOR_PICKUP', { note: 'The driver is no longer available — open to other drivers', postedBy: req.user!.sub });
      }
      await recordAuditEvent(req, { action: 'driver.suspended', targetType: 'DriverProfile', targetId: profile.id, metadata: { reason, userId: profile.userId, releasedJobs: waiting.length } }, tx);
      return waiting.length;
    });
    res.json({ ok: true, releasedJobs: released });
  } catch (err) {
    next(err);
  }
});

adminDeliveriesRouter.post('/drivers/:userId/reactivate', ...adminOnly, async (req, res, next) => {
  try {
    const { reason } = reasonSchema.parse(req.body ?? {});
    const profile = await loadDriver(String(req.params.userId));
    if (!profile.suspendedAt) throw new HttpError(409, 'Not suspended');
    await prisma.$transaction(async (tx) => {
      await tx.driverProfile.update({ where: { userId: profile.userId }, data: { suspendedAt: null, suspendedReason: null, suspendedBy: null } });
      await recordAuditEvent(req, { action: 'driver.reactivated', targetType: 'DriverProfile', targetId: profile.id, metadata: { reason, userId: profile.userId, previousReason: profile.suspendedReason } }, tx);
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
