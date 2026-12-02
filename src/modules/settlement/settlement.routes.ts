import { Router } from 'express';
import { z } from 'zod';
import { UserRole, type Order } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { assertOrderAccess } from '../../lib/orderAccess.js';
import { getSocketServer } from '../../lib/socket.js';
import { userRoom } from '../../lib/sessions.js';
import { logTrackingEvent } from '../../lib/tracking.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { pickupPointOf } from '../../lib/logistics.js';
import { assertWarehouseAccess } from '../../lib/warehouseAccess.js';
import { movePackages } from '../../lib/packages.js';
import { refundOrder } from '../ledger/ledger.service.js';
import { loadOrderForSeller } from '../dispatch/dispatch.routes.js';

// The user's rules for money when a delivery doesn't go to plan, and for
// returns (2026-12-02):
//  - A failed delivery: the driver may try again. If the package comes
//    back, the vendor settles it: approve, and the driver is paid the
//    delivery fee while the customer gets the item cost back; or dispute
//    it, and an IsleVendor admin makes the final call.
//  - Refunds never include the delivery cost once a delivery was made or
//    attempted (ledger.service.ts refundOrder). Before pickup nobody is paid.
//  - Returns: the customer asks within RETURN_WINDOW_DAYS of delivery; the
//    vendor approves or declines; the customer brings it back; once the
//    vendor has it, the customer gets the item cost back.
export const settlementRouter = Router();

export const RETURN_WINDOW_DAYS = 7;
const SELLER_ROLES = [UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN] as const;
const sellerRoom = (o: Pick<Order, 'shopId' | 'warehouseId'>) => (o.shopId ? `shop_${o.shopId}` : `warehouse_${o.warehouseId}`);
const uuid = (v: string, what: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(v)) throw new HttpError(404, `${what} not found`);
  return v;
};

/** The order's seller, for a change that moves money: the shop's owner, or the warehouse's owner or admin. */
async function loadOrderForSellerMoney(orderId: string, user: NonNullable<Express.Request['user']>) {
  const order = await loadOrderForSeller(orderId, user);
  if (order.warehouseId && user.role !== UserRole.ADMIN) await assertWarehouseAccess(order.warehouseId, user, { adminOnly: true });
  return order;
}

// ─── Failed deliveries ───────────────────────────────────────────────────

// POST /api/dispatch/orders/:id/retry — the driver who couldn't deliver
// tries again instead of bringing the package back.
settlementRouter.post('/dispatch/orders/:id/retry', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const orderId = uuid(String(req.params.id), 'Order');
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order || order.driverId !== req.user!.sub) throw new HttpError(404, 'Order not found');
    const updated = await prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({
        where: { id: orderId, driverId: req.user!.sub, status: 'DELIVERY_FAILED' },
        data: { status: 'PICKED_UP', deliveryFailureReason: null, deliveryFailureNote: null, deliveryCodeVerifiedAt: null },
      });
      if (!moved.count) throw new HttpError(409, `Only a failed delivery can be tried again (status: ${order.status.replaceAll('_', ' ')})`);
      // Packages back in the driver's hands; each is scanned at the door again.
      await movePackages(tx, orderId, ['DELIVERY_FAILED'], 'PICKED_UP');
      await logTrackingEvent(tx, orderId, 'PICKED_UP', { note: `Trying the delivery again (attempt ${order.deliveryAttempts + 1})`, postedBy: req.user!.sub });
      return tx.order.findUniqueOrThrow({ where: { id: orderId } });
    });
    getSocketServer().to(sellerRoom(updated)).to(userRoom(updated.customerId)).emit('ORDER_TRACKING_UPDATE', { orderId, note: 'Trying the delivery again' });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

const settleSchema = z
  .object({
    decision: z.enum(['APPROVE', 'DISPUTE']),
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.decision !== 'DISPUTE' || (v.note && v.note.length >= 5), { message: 'Say why the driver shouldn’t be paid', path: ['note'] });

// POST /api/dispatch/orders/:id/settle-failed — the package is back: the
// vendor approves paying the driver (the customer gets the item cost back),
// or disputes it for an admin to decide.
settlementRouter.post('/dispatch/orders/:id/settle-failed', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    const { decision, note } = settleSchema.parse(req.body ?? {});
    const order = await loadOrderForSellerMoney(uuid(String(req.params.id), 'Order'), req.user!);
    if (order.status !== 'RETURNED' || order.failedSettlement !== 'PENDING_VENDOR') throw new HttpError(409, 'There’s no failed delivery waiting for you to settle on this order');

    if (decision === 'DISPUTE') {
      const updated = await prisma.$transaction(async (tx) => {
        const u = await tx.order.update({ where: { id: order.id }, data: { failedSettlement: 'DISPUTED', failedSettlementNote: note } });
        await recordAuditEvent(req, { action: 'delivery.failed_disputed', targetType: 'Order', targetId: order.id, metadata: { note: note ?? null, attempts: order.deliveryAttempts } }, tx);
        await logTrackingEvent(tx, order.id, 'RETURNED', { note: 'The seller disputed paying the driver — IsleVendor will decide', postedBy: req.user!.sub });
        return u;
      });
      return res.json(updated);
    }

    const refunded = await refundOrder(order.id, req.user!.sub, 'Failed delivery — the seller approved paying the driver');
    const updated = await prisma.order.update({
      where: { id: refunded.id },
      data: { failedSettlement: 'DRIVER_PAID', failedSettlementNote: note || null, failedSettledAt: new Date(), failedSettledBy: req.user!.sub },
    });
    await recordAuditEvent(req, { action: 'delivery.failed_settled', targetType: 'Order', targetId: order.id, metadata: { decision: 'DRIVER_PAID', by: 'seller' } });
    if (order.driverId) getSocketServer().to(`driver_${order.driverId}`).emit('DRIVER_PAID', { orderId: order.id });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

const adminSettleSchema = z.object({
  payDriver: z.boolean(),
  reason: z.string().trim().min(5, 'Give the reason (at least 5 characters)').max(500),
});

// POST /api/admin/orders/:id/settle-failed — IsleVendor's final call on a
// failed delivery: pay the driver (the customer gets the item cost back),
// or don't (everything is refunded, as if it never went out).
settlementRouter.post('/admin/orders/:id/settle-failed', requireAuth, requireRole(UserRole.ADMIN), async (req, res, next) => {
  try {
    const { payDriver, reason } = adminSettleSchema.parse(req.body ?? {});
    const { order } = await assertOrderAccess(String(req.params.id), req.user!);
    if (order.status !== 'RETURNED' || !['PENDING_VENDOR', 'DISPUTED'].includes(order.failedSettlement ?? '')) {
      throw new HttpError(409, 'This order has no failed delivery waiting to be settled');
    }
    const refunded = await refundOrder(order.id, req.user!.sub, `Failed delivery — IsleVendor: ${reason}`, { inFull: !payDriver });
    const updated = await prisma.order.update({
      where: { id: refunded.id },
      data: { failedSettlement: payDriver ? 'DRIVER_PAID' : 'REFUNDED_IN_FULL', failedSettlementNote: reason, failedSettledAt: new Date(), failedSettledBy: req.user!.sub },
    });
    await recordAuditEvent(req, {
      action: 'delivery.failed_settled',
      targetType: 'Order',
      targetId: order.id,
      metadata: { decision: payDriver ? 'DRIVER_PAID' : 'REFUNDED_IN_FULL', by: 'admin', reason, previous: order.failedSettlement },
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/settlements — failed deliveries waiting on a decision:
// disputed ones first, then ones the vendor hasn't settled.
settlementRouter.get('/admin/settlements', requireAuth, requireRole(UserRole.ADMIN), async (_req, res, next) => {
  try {
    const orders = await prisma.order.findMany({
      where: { status: 'RETURNED', failedSettlement: { in: ['DISPUTED', 'PENDING_VENDOR'] } },
      orderBy: [{ failedSettlement: 'asc' }, { returnedAt: 'asc' }],
      take: 100,
      select: {
        id: true,
        shipmentNumber: true,
        failedSettlement: true,
        failedSettlementNote: true,
        deliveryAttempts: true,
        deliveryFailureReason: true,
        returnedAt: true,
        driverFeeJmd: true,
        totalPaidJmd: true,
        driver: { select: { fullName: true } },
        customer: { select: { fullName: true } },
        shop: { select: { shopName: true } },
        warehouse: { select: { name: true } },
        trackingEvents: { orderBy: { createdAt: 'asc' }, select: { status: true, note: true, createdAt: true } },
      },
    });
    res.json({ orders });
  } catch (err) {
    next(err);
  }
});

// ─── Returns ─────────────────────────────────────────────────────────────

const returnRequestSchema = z.object({
  reason: z.enum(['DAMAGED', 'WRONG_ITEM', 'NOT_AS_DESCRIBED', 'CHANGED_MIND', 'OTHER']),
  note: z.string().trim().max(1000).optional(),
});

/** Until when the customer can ask to return a delivered order, or null. */
export const returnWindowEnd = (order: Pick<Order, 'status' | 'deliveredAt'>) =>
  order.status === 'DELIVERED' && order.deliveredAt ? new Date(order.deliveredAt.getTime() + RETURN_WINDOW_DAYS * 24 * 3600_000) : null;

/** A return, for the customer: where to bring it once approved. */
async function returnView(r: { id: string; status: string; reason: string; note: string | null; declineReason: string | null; refundJmd: unknown; createdAt: Date; decidedAt: Date | null; receivedAt: Date | null }, order: Order) {
  const dropOff = r.status === 'APPROVED' ? await pickupPointOf(order) : null;
  return {
    id: r.id,
    status: r.status,
    reason: r.reason,
    note: r.note,
    declineReason: r.declineReason,
    refundJmd: r.refundJmd === null ? null : Number(r.refundJmd).toFixed(2),
    createdAt: r.createdAt,
    decidedAt: r.decidedAt,
    receivedAt: r.receivedAt,
    dropOff: dropOff && { name: dropOff.name, address: dropOff.address, parish: dropOff.parish, openingHours: dropOff.openingHours, phoneNumber: dropOff.phoneNumber },
  };
}

// POST /api/orders/:id/returns — the customer asks to return a delivered
// order, within RETURN_WINDOW_DAYS. The seller approves or declines.
settlementRouter.post('/orders/:id/returns', requireAuth, async (req, res, next) => {
  try {
    const input = returnRequestSchema.parse(req.body ?? {});
    const { order, access } = await assertOrderAccess(String(req.params.id), req.user!);
    if (access !== 'CUSTOMER') throw new HttpError(404, 'Order not found');
    const until = returnWindowEnd(order);
    if (!until) throw new HttpError(409, 'Only a delivered order can be returned');
    if (until.getTime() < Date.now()) throw new HttpError(409, `Returns close ${RETURN_WINDOW_DAYS} days after delivery`);
    const existing = await prisma.returnRequest.findUnique({ where: { orderId: order.id } });
    if (existing && !['CANCELLED'].includes(existing.status)) throw new HttpError(409, existing.status === 'DECLINED' ? 'The seller declined this return' : 'You’ve already asked to return this order');

    const data = { customerId: order.customerId, reason: input.reason, note: input.note || null, status: 'REQUESTED' as const, declineReason: null, decidedAt: null, decidedBy: null };
    const request = existing
      ? await prisma.returnRequest.update({ where: { id: existing.id }, data })
      : await prisma.returnRequest.create({ data: { orderId: order.id, ...data } });
    await logTrackingEvent(prisma, order.id, order.status, { note: `The customer asked to return it: ${input.reason.replaceAll('_', ' ').toLowerCase()}`, postedBy: req.user!.sub });
    getSocketServer().to(sellerRoom(order)).emit('RETURN_REQUESTED', { orderId: order.id, returnId: request.id });
    res.status(201).json(await returnView(request, order));
  } catch (err) {
    next(err);
  }
});

// GET /api/orders/:id/returns — the customer's return for an order, with
// where to bring it once approved; null if they haven't asked.
settlementRouter.get('/orders/:id/returns', requireAuth, async (req, res, next) => {
  try {
    const { order, access } = await assertOrderAccess(String(req.params.id), req.user!);
    if (access !== 'CUSTOMER') throw new HttpError(404, 'Order not found');
    const r = await prisma.returnRequest.findUnique({ where: { orderId: order.id } });
    res.json({ returnableUntil: returnWindowEnd(order), request: r ? await returnView(r, order) : null });
  } catch (err) {
    next(err);
  }
});

// POST /api/returns/:id/cancel — the customer changes their mind, before
// the item is back.
settlementRouter.post('/returns/:id/cancel', requireAuth, async (req, res, next) => {
  try {
    const r = await prisma.returnRequest.findUnique({ where: { id: uuid(String(req.params.id), 'Return') }, include: { order: true } });
    if (!r || r.customerId !== req.user!.sub) throw new HttpError(404, 'Return not found');
    if (!['REQUESTED', 'APPROVED'].includes(r.status)) throw new HttpError(409, 'This return can’t be cancelled now');
    const updated = await prisma.returnRequest.update({ where: { id: r.id }, data: { status: 'CANCELLED' } });
    getSocketServer().to(sellerRoom(r.order)).emit('RETURN_UPDATED', { orderId: r.orderId });
    res.json(await returnView(updated, r.order));
  } catch (err) {
    next(err);
  }
});

const sellerParams = z.object({ kind: z.enum(['shop', 'warehouse']), id: z.string().uuid() });

// GET /api/returns/:kind/:id — a business's return requests, newest first.
settlementRouter.get('/returns/:kind/:id', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    const { kind, id } = sellerParams.parse(req.params);
    if (kind === 'warehouse') await assertWarehouseAccess(id, req.user!);
    else {
      const shop = await prisma.shop.findUnique({ where: { id }, select: { userId: true } });
      if (!shop || (shop.userId !== req.user!.sub && req.user!.role !== UserRole.ADMIN)) throw new HttpError(403, 'You do not own this shop');
    }
    const status = z.enum(['REQUESTED', 'APPROVED', 'DECLINED', 'RECEIVED', 'CANCELLED']).optional().parse(req.query.status || undefined);
    const returns = await prisma.returnRequest.findMany({
      where: { order: kind === 'shop' ? { shopId: id } : { warehouseId: id }, ...(status && { status }) },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        customer: { select: { fullName: true, phoneNumber: true } },
        order: { select: { id: true, shipmentNumber: true, totalPaidJmd: true, deliveredAt: true, items: { select: { id: true, title: true, quantity: true } } } },
      },
    });
    res.json({ returns });
  } catch (err) {
    next(err);
  }
});

async function loadReturnForSeller(returnId: string, user: NonNullable<Express.Request['user']>) {
  const r = await prisma.returnRequest.findUnique({ where: { id: uuid(returnId, 'Return') } });
  if (!r) throw new HttpError(404, 'Return not found');
  const order = await loadOrderForSellerMoney(r.orderId, user);
  return { r, order };
}

const decideSchema = z
  .object({ approve: z.boolean(), reason: z.string().trim().max(500).optional() })
  .refine((v) => v.approve || (v.reason && v.reason.length >= 3), { message: 'Tell the customer why', path: ['reason'] });

// POST /api/returns/:id/decide — the seller approves the return (the
// customer is shown where to bring it) or declines it, with a reason.
settlementRouter.post('/returns/:id/decide', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    const { approve, reason } = decideSchema.parse(req.body ?? {});
    const { r, order } = await loadReturnForSeller(String(req.params.id), req.user!);
    if (r.status !== 'REQUESTED') throw new HttpError(409, 'This return has already been decided');
    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.returnRequest.update({
        where: { id: r.id },
        data: { status: approve ? 'APPROVED' : 'DECLINED', declineReason: approve ? null : reason, decidedAt: new Date(), decidedBy: req.user!.sub },
      });
      await logTrackingEvent(tx, order.id, order.status, { note: approve ? 'The seller approved the return' : `The seller declined the return: ${reason}`, postedBy: req.user!.sub });
      await recordAuditEvent(req, { action: approve ? 'return.approved' : 'return.declined', targetType: 'ReturnRequest', targetId: r.id, metadata: { orderId: order.id, reason: reason ?? null } }, tx);
      return u;
    });
    getSocketServer().to(userRoom(order.customerId)).emit('RETURN_UPDATED', { orderId: order.id });
    res.json(await returnView(updated, order));
  } catch (err) {
    next(err);
  }
});

const receivedSchema = z.object({ restock: z.boolean().default(false) });

// POST /api/returns/:id/received — the item is back with the seller: the
// customer is refunded the item cost (never the delivery cost), and the
// items can go back in stock.
settlementRouter.post('/returns/:id/received', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    const { restock } = receivedSchema.parse(req.body ?? {});
    const { r, order } = await loadReturnForSeller(String(req.params.id), req.user!);
    if (r.status !== 'APPROVED') throw new HttpError(409, 'Approve the return first');
    const refunded = await refundOrder(order.id, req.user!.sub, 'Returned by the customer');
    const refund = await prisma.refund.findUniqueOrThrow({ where: { orderId: order.id } });
    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.returnRequest.update({ where: { id: r.id }, data: { status: 'RECEIVED', receivedAt: new Date(), refundJmd: refund.amountJmd } });
      if (restock) {
        const items = await tx.orderItem.findMany({ where: { orderId: order.id }, include: { storeListing: { select: { masterProductId: true } } } });
        for (const item of items) {
          if (item.shopProductId) await tx.shopProduct.updateMany({ where: { id: item.shopProductId }, data: { stockQuantity: { increment: item.quantity } } });
          else if (item.storeListing) await tx.masterProduct.updateMany({ where: { id: item.storeListing.masterProductId }, data: { stockQuantity: { increment: item.quantity } } });
        }
      }
      await recordAuditEvent(req, { action: 'return.received', targetType: 'ReturnRequest', targetId: r.id, metadata: { orderId: order.id, refundJmd: refund.amountJmd.toString(), restock } }, tx);
      return u;
    });
    getSocketServer().to(userRoom(order.customerId)).emit('RETURN_UPDATED', { orderId: order.id });
    res.json({ ...(await returnView(updated, refunded)), orderStatus: refunded.status });
  } catch (err) {
    next(err);
  }
});

export { returnView };
