import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { DeliveryMethod, OrderStatus, Prisma } from '@prisma/client';
import { prisma } from './prisma.js';
import { PARISHES, type Parish } from './parishes.js';

// Shipping reports: what deliveries cost, who paid, and where the money
// went, for IsleVendor (every order) and for one business (its own). Built
// from the order rows themselves, which record each delivery's fee and how
// it was split at checkout:
//
//   fee         ISLEDASH: driverFeeJmd + isleDashCommissionJmd (the full fee,
//               express included); SELLER_DELIVERY: sellerDeliveryFeeJmd;
//               PICKUP: nothing
//   vendor      vendorShippingJmd — free shipping the business paid
//   customer    fee − vendor
//   driver      driverFeeJmd; IsleVendor: isleDashCommissionJmd
//
// Money totals count orders whose money is (or was) really there: paid and
// not refunded. Awaiting payment, cancelled and refunded orders are counted,
// not summed. IsleVendor itself never funds shipping, so "platform-funded"
// is always zero for now.

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = 366;

/** ?from=YYYY-MM-DD&to=YYYY-MM-DD (to is inclusive); the last 30 days by default. */
const rangeSchema = {
  from: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.date().optional()),
  to: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.date().optional()),
};
const blank = (v: unknown) => (v === '' ? undefined : v);

export const adminReportQuerySchema = z
  .object({
    ...rangeSchema,
    shopId: z.preprocess(blank, z.string().uuid().optional()),
    warehouseId: z.preprocess(blank, z.string().uuid().optional()),
    driverId: z.preprocess(blank, z.string().uuid().optional()),
    parish: z.preprocess(blank, z.enum(PARISHES as unknown as [Parish, ...Parish[]]).optional()),
    status: z.preprocess(blank, z.nativeEnum(OrderStatus).optional()),
    method: z.preprocess(blank, z.nativeEnum(DeliveryMethod).optional()),
    format: z.enum(['json', 'csv']).default('json'),
  })
  .transform(withRange)
  .refine((q) => q.from < q.until, { message: 'The start date must be on or before the end date' })
  .refine((q) => q.until.getTime() - q.from.getTime() <= (MAX_DAYS + 1) * DAY_MS, { message: `A report covers at most ${MAX_DAYS} days` });

export const vendorReportQuerySchema = z
  .object({ ...rangeSchema, format: z.enum(['json', 'csv']).default('json') })
  .transform(withRange)
  .refine((q) => q.from < q.until, { message: 'The start date must be on or before the end date' })
  .refine((q) => q.until.getTime() - q.from.getTime() <= (MAX_DAYS + 1) * DAY_MS, { message: `A report covers at most ${MAX_DAYS} days` });

function withRange<T extends { from?: Date; to?: Date }>(q: T) {
  const to = q.to ?? new Date();
  const from = q.from ?? new Date(to.getTime() - 30 * DAY_MS);
  // `until` is exclusive: the end of the `to` day.
  const until = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()) + DAY_MS);
  return { ...q, from, to, until };
}

const REPORT_SELECT = {
  id: true,
  createdAt: true,
  status: true,
  deliveryMethod: true,
  isExpress: true,
  shopId: true,
  warehouseId: true,
  driverId: true,
  deliveryParish: true,
  deliveryWeightLb: true,
  deliveryDistanceKm: true,
  driverFeeJmd: true,
  isleDashCommissionJmd: true,
  sellerDeliveryFeeJmd: true,
  vendorShippingJmd: true,
  wholesaleTotalJmd: true,
  resellerMarginJmd: true,
  courierName: true,
  courierCostJmd: true,
  deliveredAt: true,
  deliveryFailureReason: true,
  shop: { select: { shopName: true } },
  warehouse: { select: { name: true } },
  resellerStore: { select: { houseWarehouseId: true } },
  driver: { select: { fullName: true, driverProfile: { select: { vehicleType: true } } } },
} as const satisfies Prisma.OrderSelect;

type ReportOrder = Prisma.OrderGetPayload<{ select: typeof REPORT_SELECT }>;

const ZERO = new Decimal(0);
const d = (v: { toString(): string } | null | undefined) => (v === null || v === undefined ? ZERO : new Decimal(v.toString()));
const money = (v: Decimal) => v.toFixed(2);
const sum = (vs: Decimal[]) => vs.reduce((a, b) => a.plus(b), ZERO);
const avg = (vs: Decimal[]) => (vs.length ? sum(vs).dividedBy(vs.length) : null);
const pct = (n: number, of: number) => (of ? Math.round((n / of) * 1000) / 10 : null);

/** Statuses whose money is (or was) really held or paid out. */
const MONEY_STATUSES = new Set<OrderStatus>(['PACKING', 'READY_FOR_PICKUP', 'PICKED_UP', 'DELIVERED', 'DELIVERY_FAILED', 'RETURNED']);
/** Still on its way: the driver's fee is owed, not yet earned. */
const IN_FLIGHT = new Set<OrderStatus>(['PACKING', 'READY_FOR_PICKUP', 'PICKED_UP', 'DELIVERY_FAILED', 'RETURNED']);

/** One order's delivery money. */
export function shippingOf(o: Pick<ReportOrder, 'deliveryMethod' | 'driverFeeJmd' | 'isleDashCommissionJmd' | 'sellerDeliveryFeeJmd' | 'vendorShippingJmd'>) {
  const fee = o.deliveryMethod === 'ISLEDASH' ? d(o.driverFeeJmd).plus(d(o.isleDashCommissionJmd)) : o.deliveryMethod === 'SELLER_DELIVERY' ? d(o.sellerDeliveryFeeJmd) : ZERO;
  const vendor = d(o.vendorShippingJmd);
  return {
    fee,
    vendor,
    customer: fee.minus(vendor),
    driver: o.deliveryMethod === 'ISLEDASH' ? d(o.driverFeeJmd) : ZERO,
    platform: o.deliveryMethod === 'ISLEDASH' ? d(o.isleDashCommissionJmd) : ZERO,
  };
}

/** What the order credits the business that ships it, before free shipping (ledger.service.ts). */
function vendorEarnings(o: ReportOrder) {
  const own = d(o.sellerDeliveryFeeJmd);
  if (o.shopId) return d(o.resellerMarginJmd).plus(own);
  return d(o.wholesaleTotalJmd).plus(own).plus(o.resellerStore?.houseWarehouseId ? d(o.resellerMarginJmd) : ZERO);
}

function groupRows<K extends string>(orders: ReportOrder[], keyOf: (o: ReportOrder) => K | null) {
  const groups = new Map<K, ReportOrder[]>();
  for (const o of orders) {
    const k = keyOf(o);
    if (k !== null) groups.set(k, [...(groups.get(k) ?? []), o]);
  }
  return groups;
}

export async function adminShippingReport(q: z.infer<typeof adminReportQuerySchema>, { escrowReleaseOn }: { escrowReleaseOn: boolean }) {
  const where: Prisma.OrderWhereInput = {
    createdAt: { gte: q.from, lt: q.until },
    ...(q.shopId ? { shopId: q.shopId } : {}),
    ...(q.warehouseId ? { warehouseId: q.warehouseId } : {}),
    ...(q.driverId ? { driverId: q.driverId } : {}),
    ...(q.parish ? { deliveryParish: q.parish } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.method ? { deliveryMethod: q.method } : {}),
  };
  const all = await prisma.order.findMany({ where, select: REPORT_SELECT, orderBy: { createdAt: 'asc' } });
  const paid = all.filter((o) => MONEY_STATUSES.has(o.status));
  const s = new Map(paid.map((o) => [o.id, shippingOf(o)]));
  const of = (o: ReportOrder) => s.get(o.id)!;
  const count = (st: OrderStatus) => all.filter((o) => o.status === st).length;

  const delivered = paid.filter((o) => o.status === 'DELIVERED');
  const failed = count('DELIVERY_FAILED');
  const returned = count('RETURNED');
  const finished = delivered.length + failed + returned;
  const isleDash = paid.filter((o) => o.deliveryMethod === 'ISLEDASH');
  const shipped = paid.filter((o) => of(o).fee.greaterThan(0));

  // Paid to door: from the payment ("PACKING" event) to delivery.
  const paidAt = new Map(
    (
      await prisma.orderTrackingEvent.findMany({
        where: { orderId: { in: delivered.map((o) => o.id) }, status: 'PACKING' },
        select: { orderId: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      })
    ).map((e) => [e.orderId, e.createdAt]),
  );
  const hours = delivered.flatMap((o) => {
    const start = paidAt.get(o.id);
    return start && o.deliveredAt ? [new Decimal(o.deliveredAt.getTime() - start.getTime()).dividedBy(3_600_000)] : [];
  });

  const availableDrivers = await prisma.driverProfile.count({ where: { isOnline: true, isKycApproved: true, applicantStatus: { not: 'REJECTED' } } });

  const totals = (rows: ReportOrder[]) => ({
    orders: rows.length,
    feeJmd: money(sum(rows.map((o) => of(o).fee))),
    customerJmd: money(sum(rows.map((o) => of(o).customer))),
    vendorJmd: money(sum(rows.map((o) => of(o).vendor))),
    averageFeeJmd: avg(rows.filter((o) => of(o).fee.greaterThan(0)).map((o) => of(o).fee))?.toFixed(2) ?? null,
  });

  const byParish = [...groupRows(paid, (o) => (o.deliveryMethod === 'PICKUP' ? null : (o.deliveryParish ?? 'Unknown')))]
    .map(([parish, rows]) => ({ parish, ...totals(rows) }))
    .sort((a, b) => Number(b.feeJmd) - Number(a.feeJmd));

  const byVehicle = [...groupRows(isleDash, (o) => (o.driverId ? (o.driver?.driverProfile?.vehicleType ?? 'UNKNOWN') : null))]
    .map(([vehicleType, rows]) => ({
      vehicleType,
      ...totals(rows),
      driverJmd: money(sum(rows.map((o) => of(o).driver))),
      averageWeightLb: avg(rows.filter((o) => o.deliveryWeightLb !== null).map((o) => d(o.deliveryWeightLb)))?.toFixed(1) ?? null,
    }))
    .sort((a, b) => b.orders - a.orders);

  const byMethod = [...groupRows(paid, (o) => o.deliveryMethod)].map(([method, rows]) => ({
    method,
    ...totals(rows),
    express: rows.filter((o) => o.isExpress).length,
  }));

  const byVendor = [...groupRows(paid, (o) => (o.shopId ? `shop:${o.shopId}` : `warehouse:${o.warehouseId}`))]
    .map(([key, rows]) => {
      const earnings = sum(rows.map(vendorEarnings));
      const funded = sum(rows.map((o) => of(o).vendor));
      const courier = sum(rows.map((o) => d(o.courierCostJmd)));
      const [kind, id] = key.split(':');
      return {
        kind,
        id,
        name: rows[0].shop?.shopName ?? rows[0].warehouse?.name ?? '—',
        orders: rows.length,
        freeShippingOrders: rows.filter((o) => of(o).vendor.greaterThan(0)).length,
        earningsJmd: money(earnings),
        vendorFundedJmd: money(funded),
        courierCostJmd: money(courier),
        // A rough guide: earnings less what delivery cost the business.
        estimatedNetJmd: money(earnings.minus(funded).minus(courier)),
      };
    })
    .sort((a, b) => Number(b.vendorFundedJmd) - Number(a.vendorFundedJmd) || b.orders - a.orders)
    .slice(0, 50);

  return {
    range: { from: q.from.toISOString().slice(0, 10), to: q.to.toISOString().slice(0, 10) },
    counts: {
      orders: all.length,
      shipments: shipped.length,
      pending: count('PACKING') + count('READY_FOR_PICKUP'),
      active: count('PICKED_UP'),
      delivered: delivered.length,
      failed,
      returned,
      cancelled: count('CANCELLED'),
      refunded: count('REFUNDED'),
      awaitingPayment: count('AWAITING_PAYMENT'),
      externalCourier: paid.filter((o) => o.courierName).length,
      express: paid.filter((o) => o.isExpress).length,
      freeShipping: paid.filter((o) => of(o).vendor.greaterThan(0)).length,
      availableDriversNow: availableDrivers,
    },
    rates: {
      completionPercent: pct(delivered.length, finished),
      failedPercent: pct(failed + returned, finished),
    },
    money: {
      shippingRevenueJmd: money(sum(paid.map((o) => of(o).fee))),
      isleDashRevenueJmd: money(sum(isleDash.map((o) => of(o).fee))),
      customerPaidJmd: money(sum(paid.map((o) => of(o).customer))),
      vendorFundedJmd: money(sum(paid.map((o) => of(o).vendor))),
      platformFundedJmd: '0.00',
      driverEarningsJmd: money(sum(isleDash.map((o) => of(o).driver))),
      driverEarnedJmd: money(sum(delivered.map((o) => of(o).driver))),
      // Drivers' fees on deliveries not yet made: held, owed once delivered.
      outstandingDriverJmd: money(sum(isleDash.filter((o) => IN_FLIGHT.has(o.status)).map((o) => of(o).driver))),
      platformCommissionJmd: money(sum(isleDash.map((o) => of(o).platform))),
      sellerDeliveryFeesJmd: money(sum(paid.filter((o) => o.deliveryMethod === 'SELLER_DELIVERY').map((o) => of(o).fee))),
      courierCostJmd: money(sum(paid.map((o) => d(o.courierCostJmd)))),
    },
    averages: {
      feeJmd: avg(shipped.map((o) => of(o).fee))?.toFixed(2) ?? null,
      weightLb: avg(isleDash.filter((o) => o.deliveryWeightLb !== null).map((o) => d(o.deliveryWeightLb)))?.toFixed(1) ?? null,
      distanceKm: avg(isleDash.filter((o) => o.deliveryDistanceKm !== null).map((o) => d(o.deliveryDistanceKm)))?.toFixed(1) ?? null,
      deliveryHours: avg(hours)?.toFixed(1) ?? null,
    },
    byParish,
    byVehicle,
    byMethod,
    byVendor,
    reconciliation: await reconcileDrivers(delivered.filter((o) => o.deliveryMethod === 'ISLEDASH' && d(o.driverFeeJmd).greaterThan(0)), escrowReleaseOn),
    orders: paid,
  };
}

/**
 * Every delivered IsleDash order should have paid its driver exactly their
 * fee (releaseEscrowForOrder). Lists the ones that didn't — a missing or
 * wrong driver leg — for someone to look into.
 */
async function reconcileDrivers(delivered: ReportOrder[], escrowReleaseOn: boolean) {
  const legs = await prisma.ledgerTransaction.groupBy({
    by: ['orderId'],
    where: { orderId: { in: delivered.map((o) => o.id) }, reversedAt: null, recipientAccount: { accountType: 'DRIVER' } },
    _sum: { amountJmd: true },
  });
  const paidOut = new Map(legs.map((l) => [l.orderId, d(l._sum.amountJmd)]));
  const mismatches = delivered
    .filter((o) => !(paidOut.get(o.id) ?? ZERO).equals(d(o.driverFeeJmd)))
    .map((o) => ({ orderId: o.id, expectedJmd: money(d(o.driverFeeJmd)), paidJmd: money(paidOut.get(o.id) ?? ZERO) }));
  return {
    checked: delivered.length,
    expectedJmd: money(sum(delivered.map((o) => d(o.driverFeeJmd)))),
    paidJmd: money(sum([...paidOut.values()])),
    mismatches: mismatches.slice(0, 50),
    mismatchCount: mismatches.length,
    note: escrowReleaseOn ? null : 'Escrow release is switched off, so drivers aren’t credited on delivery yet — every delivered order shows as unpaid.',
  };
}

// ── One business's report ───────────────────────────────────────────────────

export async function vendorShippingReport(business: { kind: 'shop' | 'warehouse'; id: string }, q: z.infer<typeof vendorReportQuerySchema>) {
  const orders = await prisma.order.findMany({
    where: {
      createdAt: { gte: q.from, lt: q.until },
      status: { in: [...MONEY_STATUSES] },
      ...(business.kind === 'shop' ? { shopId: business.id } : { warehouseId: business.id }),
    },
    select: {
      ...REPORT_SELECT,
      items: { select: { title: true, quantity: true, goodsTotalJmd: true, freeShipping: true, shopProductId: true, storeListing: { select: { masterProductId: true } } } },
    },
    orderBy: { createdAt: 'desc' },
  });

  // Each order's delivery shared across its items: the business's free
  // shipping across the free-shipping items, the customer's part across
  // all, both by the items' value.
  const products = new Map<string, { productId: string; title: string; units: number; orders: number; customerJmd: Decimal; vendorJmd: Decimal }>();
  for (const o of orders) {
    const { customer, vendor } = shippingOf(o);
    const share = (amount: Decimal, items: typeof o.items) => {
      const whole = sum(items.map((i) => d(i.goodsTotalJmd)));
      return (i: (typeof o.items)[number]) => (whole.isZero() ? amount.dividedBy(items.length) : amount.times(d(i.goodsTotalJmd)).dividedBy(whole));
    };
    const free = o.items.filter((i) => i.freeShipping);
    const vendorShare = share(vendor, free.length ? free : o.items);
    const customerShare = share(customer, o.items);
    for (const i of o.items) {
      const productId = i.shopProductId ?? i.storeListing?.masterProductId ?? i.title;
      const p = products.get(productId) ?? { productId, title: i.title, units: 0, orders: 0, customerJmd: ZERO, vendorJmd: ZERO };
      p.units += i.quantity;
      p.orders += 1;
      p.customerJmd = p.customerJmd.plus(customerShare(i));
      if (!free.length || i.freeShipping) p.vendorJmd = p.vendorJmd.plus(vendorShare(i));
      products.set(productId, p);
    }
  }

  const of = orders.map((o) => ({ o, s: shippingOf(o) }));
  const free = sum(of.map(({ s }) => s.vendor));
  const courier = sum(orders.map((o) => d(o.courierCostJmd)));
  return {
    range: { from: q.from.toISOString().slice(0, 10), to: q.to.toISOString().slice(0, 10) },
    totals: {
      orders: orders.length,
      // What delivery cost the business: free shipping it paid, plus outside couriers.
      shippingExpensesJmd: money(free.plus(courier)),
      freeShippingJmd: money(free),
      freeShippingOrders: of.filter(({ s }) => s.vendor.greaterThan(0)).length,
      isleDashDeductionsJmd: money(sum(of.filter(({ o }) => o.deliveryMethod === 'ISLEDASH').map(({ s }) => s.vendor))),
      customerPaidJmd: money(sum(of.map(({ s }) => s.customer))),
      // Your own delivery: what customers paid you for it.
      ownDeliveryIncomeJmd: money(sum(of.filter(({ o }) => o.deliveryMethod === 'SELLER_DELIVERY').map(({ s }) => s.customer))),
      courierCostJmd: money(courier),
      externalCourierShipments: orders.filter((o) => o.courierName).length,
    },
    byProduct: [...products.values()]
      .map((p) => ({ productId: p.productId, title: p.title, units: p.units, orders: p.orders, customerPaidJmd: money(p.customerJmd), youPaidJmd: money(p.vendorJmd) }))
      .sort((a, b) => Number(b.youPaidJmd) - Number(a.youPaidJmd) || b.orders - a.orders),
    byOrder: of.map(({ o, s }) => ({
      orderId: o.id,
      createdAt: o.createdAt,
      status: o.status,
      method: o.deliveryMethod,
      isExpress: o.isExpress,
      parish: o.deliveryParish,
      feeJmd: money(s.fee),
      customerPaidJmd: money(s.customer),
      youPaidJmd: money(s.vendor),
      courierName: o.courierName,
      courierCostJmd: o.courierCostJmd === null ? null : money(d(o.courierCostJmd)),
      items: o.items.map((i) => `${i.quantity} × ${i.title}`).join(', '),
    })),
  };
}

// ── CSV ─────────────────────────────────────────────────────────────────────

// Quoted, with formulas neutralised (a title or courier name typed as
// "=HYPERLINK(...)" stays text) — the same as the financial reports.
const cell = (v: unknown) => {
  const text = v === null || v === undefined ? '' : String(v);
  return `"${(/^[=+@]/.test(text) || /^-[^0-9]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
};
export const toCsv = (header: string[], rows: unknown[][]) => [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');

export function adminReportCsv(orders: ReportOrder[]) {
  return toCsv(
    ['created_at', 'order_id', 'status', 'method', 'express', 'seller', 'parish', 'driver', 'vehicle', 'weight_lb', 'distance_km', 'fee_jmd', 'customer_paid_jmd', 'vendor_funded_jmd', 'driver_jmd', 'isledash_commission_jmd', 'courier', 'courier_cost_jmd', 'delivered_at', 'failure_reason'],
    orders.map((o) => {
      const s = shippingOf(o);
      return [
        o.createdAt.toISOString(),
        o.id,
        o.status,
        o.deliveryMethod,
        o.isExpress ? 'yes' : '',
        o.shop?.shopName ?? o.warehouse?.name,
        o.deliveryParish,
        o.driver?.fullName,
        o.driver?.driverProfile?.vehicleType,
        o.deliveryWeightLb?.toString(),
        o.deliveryDistanceKm?.toString(),
        money(s.fee),
        money(s.customer),
        money(s.vendor),
        money(s.driver),
        money(s.platform),
        o.courierName,
        o.courierCostJmd?.toString(),
        o.deliveredAt?.toISOString(),
        o.deliveryFailureReason,
      ];
    }),
  );
}

export function vendorReportCsv(report: Awaited<ReturnType<typeof vendorShippingReport>>) {
  return toCsv(
    ['created_at', 'order_id', 'status', 'method', 'express', 'parish', 'items', 'fee_jmd', 'customer_paid_jmd', 'you_paid_jmd', 'courier', 'courier_cost_jmd'],
    report.byOrder.map((r) => [r.createdAt.toISOString(), r.orderId, r.status, r.method, r.isExpress ? 'yes' : '', r.parish, r.items, r.feeJmd, r.customerPaidJmd, r.youPaidJmd, r.courierName, r.courierCostJmd]),
  );
}

export function sendCsv(res: { setHeader(k: string, v: string): void; send(body: string): void }, name: string, range: { from: string; to: string }, csv: string) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}-${range.from}-to-${range.to}.csv"`);
  res.send(csv);
}
