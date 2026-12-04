import { Router } from 'express';
import { z } from 'zod';
import { Prisma, UserRole, type OrderStatus } from '@prisma/client';
import { Decimal } from 'decimal.js';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';

// The IsleDash app's own screens about the driver (epic slice B): the home
// figures, delivery history with receipts, and a notifications feed. All
// read-only, all worked out from records that already exist — the ledger,
// orders, proofs of delivery and payouts — so nothing here can disagree
// with the website.
export const driverSelfRouter = Router();
const driverOnly = [requireAuth, requireRole(UserRole.DRIVER)] as const;

// Jamaica keeps UTC-5 all year (no daylight saving).
const JAMAICA_OFFSET_MS = 5 * 3600_000;

/** Midnight in Jamaica at the start of today, this week (Monday) and this month, as instants. */
export function periodStarts(now = new Date()) {
  const local = new Date(now.getTime() - JAMAICA_OFFSET_MS);
  const day = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const sinceMonday = (local.getUTCDay() + 6) % 7;
  const toInstant = (ms: number) => new Date(ms + JAMAICA_OFFSET_MS);
  return {
    today: toInstant(day),
    week: toInstant(day - sinceMonday * 86_400_000),
    month: toInstant(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1)),
  };
}

/** The driver's own legs: what each delivery paid (or will pay) them. */
async function driverLegs(userId: string, where: Prisma.LedgerTransactionWhereInput = {}) {
  return prisma.ledgerTransaction.findMany({
    where: { recipientAccount: { userId, accountType: 'DRIVER' }, reversedAt: null, ...where },
    select: { amountJmd: true, escrowState: true, createdAt: true, orderId: true, order: { select: { deliveredAt: true, failedSettledAt: true } } },
  });
}

/** When a leg was earned: the delivery, or the vendor paying a failed attempt. */
const earnedAt = (leg: Awaited<ReturnType<typeof driverLegs>>[number]) => leg.order.deliveredAt ?? leg.order.failedSettledAt ?? leg.createdAt;

// GET /api/driver/summary — the home screen.
driverSelfRouter.get('/summary', ...driverOnly, async (req, res, next) => {
  try {
    const userId = req.user!.sub;
    const starts = periodStarts();
    const [legs, accounts, active, delivered, profile] = await Promise.all([
      driverLegs(userId),
      prisma.ledgerAccount.findMany({ where: { userId, accountType: 'DRIVER' }, select: { pendingBalanceJmd: true, availableBalanceJmd: true } }),
      prisma.order.count({ where: { driverId: userId, status: { in: ['READY_FOR_PICKUP', 'PICKED_UP', 'DELIVERY_FAILED'] } } }),
      prisma.order.findMany({ where: { driverId: userId, status: 'DELIVERED', deliveredAt: { gte: starts.month } }, select: { deliveredAt: true } }),
      prisma.driverProfile.findUnique({ where: { userId }, select: { isOnline: true, vehicleType: true, suspendedAt: true, suspendedReason: true } }),
    ]);

    const earned = { today: new Decimal(0), week: new Decimal(0), month: new Decimal(0) };
    for (const leg of legs) {
      if (leg.escrowState !== 'AVAILABLE') continue;
      const at = earnedAt(leg);
      for (const k of ['today', 'week', 'month'] as const) if (at >= starts[k]) earned[k] = earned[k].plus(leg.amountJmd.toString());
    }
    const count = (since: Date) => delivered.filter((o) => o.deliveredAt! >= since).length;
    const sum = (k: 'pendingBalanceJmd' | 'availableBalanceJmd') => accounts.reduce((t, a) => t.plus(a[k].toString()), new Decimal(0)).toFixed(2);

    res.json({
      earnings: { todayJmd: earned.today.toFixed(2), weekJmd: earned.week.toFixed(2), monthJmd: earned.month.toFixed(2) },
      deliveries: { today: count(starts.today), week: count(starts.week), month: delivered.length },
      balance: { pendingJmd: sum('pendingBalanceJmd'), availableJmd: sum('availableBalanceJmd') },
      activeDeliveries: active,
      isOnline: profile?.isOnline ?? false,
      vehicleType: profile?.vehicleType ?? null,
      suspended: profile?.suspendedAt ? { at: profile.suspendedAt, reason: profile.suspendedReason } : null,
    });
  } catch (err) {
    next(err);
  }
});

// ─── History ─────────────────────────────────────────────────────────────

const HISTORY_FILTERS: Record<string, OrderStatus[]> = {
  all: ['DELIVERED', 'DELIVERY_FAILED', 'RETURNED', 'REFUNDED', 'CANCELLED'],
  delivered: ['DELIVERED'],
  failed: ['DELIVERY_FAILED', 'RETURNED'],
};
const PAGE_SIZE = 30;

const historyQuery = z.object({
  status: z.enum(['all', 'delivered', 'failed']).default('all'),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

/** A Jamaica calendar day ("2026-12-02") as the instant it starts. */
const jamaicaDay = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) + JAMAICA_OFFSET_MS);

// GET /api/driver/history?status=all|delivered|failed&from=YYYY-MM-DD&to=YYYY-MM-DD&page=1
// Finished work, newest first, with what each paid.
driverSelfRouter.get('/history', ...driverOnly, async (req, res, next) => {
  try {
    const q = historyQuery.parse(req.query);
    const userId = req.user!.sub;
    const range: Prisma.DateTimeFilter = {};
    if (q.from) range.gte = jamaicaDay(q.from);
    if (q.to) range.lt = new Date(jamaicaDay(q.to).getTime() + 86_400_000);
    const dated = q.from || q.to;
    const where: Prisma.OrderWhereInput = {
      driverId: userId,
      status: { in: HISTORY_FILTERS[q.status] },
      ...(dated ? { OR: [{ deliveredAt: range }, { deliveredAt: null, createdAt: range }] } : {}),
    };
    const [total, orders] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        orderBy: [{ deliveredAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        skip: (q.page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        select: {
          id: true, status: true, shipmentNumber: true, deliveryAddress: true, deliveryParish: true, deliveredAt: true, createdAt: true, failedSettledAt: true,
          driverFeeJmd: true, returnOfOrderId: true, deliveryFailureReason: true, failedSettlement: true,
          shop: { select: { shopName: true } }, warehouse: { select: { name: true } }, resellerStore: { select: { storeName: true } },
          deliveryProof: { select: { receiptNumber: true } },
          _count: { select: { packages: { where: { status: { not: 'CANCELLED' } } } } },
        },
      }),
    ]);
    const legs = await driverLegs(userId, { orderId: { in: orders.map((o) => o.id) } });
    const paid = new Map(legs.map((l) => [l.orderId, l]));

    res.json({
      page: q.page,
      pageSize: PAGE_SIZE,
      total,
      items: orders.map((o) => {
        const leg = paid.get(o.id);
        return {
          id: o.id,
          status: o.status,
          shipmentNumber: o.shipmentNumber,
          isReturnTrip: Boolean(o.returnOfOrderId),
          from: o.shop?.shopName ?? o.warehouse?.name ?? o.resellerStore?.storeName ?? null,
          // The area only: the full address stays with the order.
          area: o.deliveryParish,
          at: o.deliveredAt ?? o.failedSettledAt ?? o.createdAt,
          packageCount: o._count.packages,
          receiptNumber: o.deliveryProof?.receiptNumber ?? null,
          failureReason: o.deliveryFailureReason,
          failedSettlement: o.failedSettlement,
          // What the driver was paid: null when nothing was (or not yet).
          earnedJmd: leg && leg.escrowState === 'AVAILABLE' ? new Decimal(leg.amountJmd.toString()).toFixed(2) : null,
          pendingJmd: leg && leg.escrowState !== 'AVAILABLE' ? new Decimal(leg.amountJmd.toString()).toFixed(2) : null,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/driver/history/:id/receipt — the proof of one finished delivery,
// for the driver who made it. Not the signature image: that stays with the
// customer, the seller and IsleVendor.
driverSelfRouter.get('/history/:id/receipt', ...driverOnly, async (req, res, next) => {
  try {
    const parsed = z.string().uuid().safeParse(req.params.id);
    if (!parsed.success) throw new HttpError(404, 'Delivery not found');
    const userId = req.user!.sub;
    const order = await prisma.order.findFirst({
      where: { id: parsed.data, driverId: userId },
      select: {
        id: true, status: true, shipmentNumber: true, deliveryParish: true, deliveredAt: true, driverFeeJmd: true, returnOfOrderId: true,
        shop: { select: { shopName: true } }, warehouse: { select: { name: true } }, resellerStore: { select: { storeName: true } },
        packages: { where: { status: { not: 'CANCELLED' } }, orderBy: { sequence: 'asc' }, select: { trackingNumber: true, weightLb: true } },
        deliveryProof: { select: { receiptNumber: true, recipientName: true, receivedByCustomer: true, codeVerified: true, packageCount: true, statement: true, signedAt: true } },
      },
    });
    if (!order) throw new HttpError(404, 'Delivery not found');
    const [leg] = await driverLegs(userId, { orderId: order.id });
    res.json({
      id: order.id,
      status: order.status,
      shipmentNumber: order.shipmentNumber,
      isReturnTrip: Boolean(order.returnOfOrderId),
      from: order.shop?.shopName ?? order.warehouse?.name ?? order.resellerStore?.storeName ?? null,
      area: order.deliveryParish,
      deliveredAt: order.deliveredAt,
      packages: order.packages.map((p) => ({ trackingNumber: p.trackingNumber, weightLb: Number(p.weightLb) })),
      proof: order.deliveryProof,
      earnedJmd: leg && leg.escrowState === 'AVAILABLE' ? new Decimal(leg.amountJmd.toString()).toFixed(2) : null,
      pendingJmd: leg && leg.escrowState !== 'AVAILABLE' ? new Decimal(leg.amountJmd.toString()).toFixed(2) : null,
    });
  } catch (err) {
    next(err);
  }
});

// ─── Notifications ───────────────────────────────────────────────────────

const FEED_DAYS = 30;
const FEED_LIMIT = 60;
const DOC_LABELS = { licenseExpiry: 'Driver’s licence', insuranceCertExpiry: 'Insurance certificate', registrationCertExpiry: 'Vehicle registration' } as const;
const money = (v: { toString(): string }) => `J$${new Decimal(v.toString()).toNumber().toLocaleString('en-JM', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

interface FeedItem {
  id: string;
  kind: 'EARNING' | 'REVERSAL' | 'PAYOUT' | 'FAILED_DECISION' | 'DOCUMENT' | 'ACCOUNT';
  title: string;
  body: string;
  at: Date;
  orderId?: string;
}

// GET /api/driver/notifications — what changed for the driver in the last
// 30 days, newest first: pay credited or reversed, withdrawals moving,
// vendors deciding failed deliveries, documents expiring, suspension. It's
// worked out from the records each time; which ones the driver has seen is
// kept on the phone.
driverSelfRouter.get('/notifications', ...driverOnly, async (req, res, next) => {
  try {
    const userId = req.user!.sub;
    const since = new Date(Date.now() - FEED_DAYS * 86_400_000);
    const [legs, reversed, payouts, failed, profile] = await Promise.all([
      prisma.ledgerTransaction.findMany({
        where: { recipientAccount: { userId, accountType: 'DRIVER' }, escrowState: 'AVAILABLE', OR: [{ order: { deliveredAt: { gte: since } } }, { order: { failedSettledAt: { gte: since } } }] },
        select: { id: true, amountJmd: true, orderId: true, order: { select: { shipmentNumber: true, deliveredAt: true, failedSettledAt: true, status: true } } },
        take: FEED_LIMIT,
      }),
      prisma.ledgerTransaction.findMany({
        where: { recipientAccount: { userId, accountType: 'DRIVER' }, reversedAt: { gte: since } },
        select: { id: true, amountJmd: true, reversedAt: true, orderId: true, order: { select: { shipmentNumber: true } } },
        take: FEED_LIMIT,
      }),
      prisma.payout.findMany({
        where: { ledgerAccount: { userId }, OR: [{ createdAt: { gte: since } }, { settledAt: { gte: since } }] },
        select: { id: true, amountJmd: true, status: true, createdAt: true, settledAt: true, expectedBy: true, note: true },
        take: FEED_LIMIT,
      }),
      prisma.order.findMany({
        where: { driverId: userId, failedSettledAt: { gte: since } },
        select: { id: true, shipmentNumber: true, failedSettlement: true, failedSettledAt: true },
        take: FEED_LIMIT,
      }),
      prisma.driverProfile.findUnique({ where: { userId }, select: { suspendedAt: true, suspendedReason: true, licenseExpiry: true, insuranceCertExpiry: true, registrationCertExpiry: true } }),
    ]);

    const items: FeedItem[] = [];
    const ref = (n: string | null) => (n ? ` for ${n}` : '');
    for (const l of legs) {
      const paidForFailed = l.order.status !== 'DELIVERED';
      items.push({
        id: `earn-${l.id}`,
        kind: 'EARNING',
        title: `You earned ${money(l.amountJmd)}`,
        body: paidForFailed ? `The vendor paid your attempt${ref(l.order.shipmentNumber)}.` : `Delivery${ref(l.order.shipmentNumber)} is complete; the money is ready to withdraw.`,
        at: (paidForFailed ? l.order.failedSettledAt : l.order.deliveredAt) ?? new Date(),
        orderId: l.orderId,
      });
    }
    for (const l of reversed) {
      items.push({ id: `rev-${l.id}`, kind: 'REVERSAL', title: `${money(l.amountJmd)} taken back`, body: `The pay${ref(l.order.shipmentNumber)} was reversed after a refund.`, at: l.reversedAt!, orderId: l.orderId });
    }
    for (const p of payouts) {
      items.push({ id: `payout-${p.id}`, kind: 'PAYOUT', title: `Withdrawal of ${money(p.amountJmd)} requested`, body: p.expectedBy ? `It should reach you by ${p.expectedBy.toISOString().slice(0, 10)}.` : 'IsleVendor will send it to your account.', at: p.createdAt });
      if (p.settledAt && p.settledAt >= since && (p.status === 'PAID' || p.status === 'FAILED')) {
        items.push({
          id: `payout-${p.id}-${p.status}`,
          kind: 'PAYOUT',
          title: p.status === 'PAID' ? `${money(p.amountJmd)} sent to your account` : `Withdrawal of ${money(p.amountJmd)} failed`,
          body: p.status === 'PAID' ? 'Your withdrawal was paid.' : `${p.note ?? 'Check your payout details.'} The money is back in your balance.`,
          at: p.settledAt,
        });
      }
    }
    const DECISION: Record<string, string> = {
      PENDING_VENDOR: 'The package is back with the vendor, who will decide whether you’re paid for the attempt.',
      DISPUTED: 'The vendor disputed paying for the attempt. IsleVendor will make the final call.',
      DRIVER_PAID: 'You’re paid for the attempt.',
      REFUNDED_IN_FULL: 'IsleVendor decided the attempt isn’t paid; the customer was refunded in full.',
    };
    for (const o of failed) {
      if (!o.failedSettlement) continue;
      items.push({ id: `failed-${o.id}-${o.failedSettlement}`, kind: 'FAILED_DECISION', title: `Failed delivery${ref(o.shipmentNumber)}`, body: DECISION[o.failedSettlement] ?? '', at: o.failedSettledAt!, orderId: o.id });
    }
    if (profile) {
      if (profile.suspendedAt) items.push({ id: `suspended-${profile.suspendedAt.getTime()}`, kind: 'ACCOUNT', title: 'Your account is suspended', body: profile.suspendedReason ?? 'Contact IsleVendor.', at: profile.suspendedAt });
      const now = Date.now();
      for (const [field, label] of Object.entries(DOC_LABELS) as [keyof typeof DOC_LABELS, string][]) {
        const expiry = profile[field];
        if (!expiry) continue;
        const days = Math.ceil((expiry.getTime() - now) / 86_400_000);
        if (days > 7) continue;
        items.push({
          id: `doc-${field}-${expiry.toISOString().slice(0, 10)}`,
          kind: 'DOCUMENT',
          title: days < 0 ? `${label} has expired` : `${label} expires ${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`}`,
          body: 'Upload the new one on IsleVendor to keep taking jobs.',
          // Shown at the top while it's urgent.
          at: new Date(Math.min(now, expiry.getTime())),
        });
      }
    }

    items.sort((a, b) => b.at.getTime() - a.at.getTime());
    res.json({ items: items.slice(0, FEED_LIMIT) });
  } catch (err) {
    next(err);
  }
});
