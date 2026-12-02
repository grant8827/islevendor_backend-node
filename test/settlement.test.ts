import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import {
  acceptDriver,
  api,
  createDriver,
  createLedgerAccount,
  createShop,
  createUser,
  ensurePlatformAccount,
  payOrders,
  prisma,
  startServer,
  type TestServer,
  type TestUser,
} from './helpers.js';
import { releaseEscrowForOrder } from '../src/modules/ledger/ledger.service.js';
import { env } from '../src/env.js';

// The user's money rules (modules/settlement, ledger.service.ts refundOrder):
// failed deliveries settled by the vendor (or an admin), refunds that never
// include the delivery cost once a delivery was made, returns.
describe('failed-delivery settlement and returns', () => {
  let server: TestServer;
  let customer: TestUser, admin: TestUser, owner: TestUser, driver: TestUser;
  let shopId: string, plainId: string, freeId: string;
  const FLAT = { baseFeeJmd: 1500, fallbackFeeJmd: 1500, extraItemPercent: 50, driverSharePercent: 80 };
  const RESET = { baseFeeJmd: 300, fallbackFeeJmd: 300, extraItemPercent: 50, driverSharePercent: 100 };

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });
  const d = (v: { toString(): string }) => new Decimal(v.toString());

  /** A paid IsleDash order for one product. */
  async function paidOrder(productId = plainId) {
    const res = await call('POST', '/orders/checkout', customer, {
      items: [{ kind: 'STORE', storeId: shopId, masterProductId: productId, quantity: 1 }],
      deliveryMethods: { [`shop:${shopId}`]: 'ISLEDASH' },
      deliveryAddress: '1 Main Street',
      deliveryParish: 'St. Andrew',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const id = res.body.orders[0].id as string;
    await payOrders(server, [id]);
    return prisma.order.findUniqueOrThrow({ where: { id } });
  }

  /** What the customer paid for delivery: driver fee + IsleVendor's share, less what the shop paid. */
  const customerShipping = (o: { driverFeeJmd: unknown; isleDashCommissionJmd: unknown; sellerDeliveryFeeJmd: unknown; vendorShippingJmd: unknown }) =>
    d(o.driverFeeJmd as string).plus(o.isleDashCommissionJmd as string).plus(o.sellerDeliveryFeeJmd as string).minus(o.vendorShippingJmd as string);

  const legsOf = async (orderId: string) => {
    const legs = await prisma.ledgerTransaction.findMany({ where: { orderId, reversedAt: null }, include: { recipientAccount: { select: { accountType: true } } } });
    return Object.fromEntries(legs.map((l) => [l.recipientAccount.accountType, d(l.amountJmd).toFixed(2)]));
  };

  before(async () => {
    server = await startServer();
    [customer, admin, owner] = await Promise.all([createUser('CUSTOMER'), createUser('ADMIN'), createUser('STORE')]);
    await ensurePlatformAccount();
    await createLedgerAccount(owner.id, 'STORE');
    Object.assign(env, { WIPAY_API_KEY: 'test-wipay-key', ENABLE_WIPAY_WEBHOOKS: true, ENABLE_ESCROW_RELEASE: true, ENABLE_INTERNAL_REFUNDS: true });
    await call('PUT', '/admin/settings/isledash', admin, FLAT);
    shopId = await createShop(owner.id);
    await call('PUT', `/shop/${shopId}/delivery-options`, owner, { offersIsleDash: true, offersSellerDelivery: false, offersPickup: false });
    plainId = (await prisma.shopProduct.create({ data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Kettle', category: 'Home', priceJmd: 4000, stockQuantity: 20 } })).id;
    freeId = (await prisma.shopProduct.create({ data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Fan', category: 'Home', priceJmd: 10_000, stockQuantity: 20, offersFreeShipping: true } })).id;
    driver = await createDriver();
    await acceptDriver(driver, { shopId });
  });

  after(async () => {
    Object.assign(env, { WIPAY_API_KEY: '', ENABLE_WIPAY_WEBHOOKS: false, ENABLE_ESCROW_RELEASE: false, ENABLE_INTERNAL_REFUNDS: false });
    await call('PUT', '/admin/settings/isledash', admin, RESET);
    await server.close();
  });

  it('refunds everything when an order is cancelled before pickup — nobody is paid', async () => {
    const order = await paidOrder();
    const res = await call('POST', `/shop/${shopId}/orders/${order.id}/refund`, owner, { reason: 'Out of stock' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(d((await prisma.refund.findUniqueOrThrow({ where: { orderId: order.id } })).amountJmd).toFixed(2), d(order.totalPaidJmd).toFixed(2));
    assert.deepEqual(await legsOf(order.id), {});
  });

  it('lets the driver try again, then the vendor approves paying them once it’s back', async () => {
    const order = await paidOrder();
    await prisma.order.update({ where: { id: order.id }, data: { driverId: driver.id, status: 'PICKED_UP' } });
    const fail = () => call('POST', `/dispatch/orders/${order.id}/failed`, driver, { reason: 'CUSTOMER_UNAVAILABLE' });
    assert.equal((await fail()).status, 200);
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/retry`, driver)).status, 200);
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status, 'PICKED_UP');
    assert.equal((await fail()).status, 200);
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryAttempts, 2);

    assert.equal((await call('POST', `/dispatch/orders/${order.id}/settle-failed`, owner, { decision: 'APPROVE' })).status, 409, 'not back yet');
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/returned`, owner, { restock: true })).status, 200);
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).failedSettlement, 'PENDING_VENDOR');

    const settled = await call('POST', `/dispatch/orders/${order.id}/settle-failed`, owner, { decision: 'APPROVE' });
    assert.equal(settled.status, 200, JSON.stringify(settled.body));
    assert.equal(settled.body.failedSettlement, 'DRIVER_PAID');
    assert.equal(settled.body.status, 'REFUNDED');

    const refund = await prisma.refund.findUniqueOrThrow({ where: { orderId: order.id } });
    assert.equal(d(refund.amountJmd).toFixed(2), d(order.totalPaidJmd).minus(customerShipping(order)).toFixed(2), 'the item cost, not the delivery');
    const legs = await legsOf(order.id);
    assert.equal(legs.DRIVER, d(order.driverFeeJmd).toFixed(2), 'the driver is paid their fee');
    assert.equal(legs.PLATFORM, d(order.isleDashCommissionJmd).toFixed(2), 'IsleVendor keeps its share of the delivery fee');
    assert.equal(legs.STORE, undefined, 'the shop gives the item price back');
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/settle-failed`, owner, { decision: 'APPROVE' })).status, 409, 'once');
  });

  it('sends a disputed failed delivery to IsleVendor, who can refund everything', async () => {
    const order = await paidOrder();
    await prisma.order.update({ where: { id: order.id }, data: { driverId: driver.id, status: 'RETURNED', failedSettlement: 'PENDING_VENDOR' } });
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/settle-failed`, owner, { decision: 'DISPUTE' })).status, 400, 'needs a reason');
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/settle-failed`, owner, { decision: 'DISPUTE', note: 'Customer was home all day' })).status, 200);
    const queue = (await call('GET', '/admin/settlements', admin)).body.orders;
    assert.ok(queue.some((o: any) => o.id === order.id && o.failedSettlement === 'DISPUTED'));
    assert.equal((await call('POST', `/admin/orders/${order.id}/settle-failed`, owner, { payDriver: false, reason: 'Driver never went' })).status, 403);

    const ruled = await call('POST', `/admin/orders/${order.id}/settle-failed`, admin, { payDriver: false, reason: 'GPS shows the driver never went' });
    assert.equal(ruled.status, 200, JSON.stringify(ruled.body));
    assert.equal(ruled.body.failedSettlement, 'REFUNDED_IN_FULL');
    assert.equal(d((await prisma.refund.findUniqueOrThrow({ where: { orderId: order.id } })).amountJmd).toFixed(2), d(order.totalPaidJmd).toFixed(2));
    assert.deepEqual(await legsOf(order.id), {}, 'nobody is paid');
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'delivery.failed_settled', targetId: order.id } }));
  });

  it('handles a return: within 7 days, approved by the seller, refunded without the delivery cost', async () => {
    const order = await paidOrder();
    await prisma.order.update({ where: { id: order.id }, data: { driverId: driver.id, status: 'DELIVERED', deliveredAt: new Date() } });
    await prisma.$transaction((tx) => releaseEscrowForOrder(tx, order.id));

    const ask = await call('POST', `/orders/${order.id}/returns`, customer, { reason: 'NOT_AS_DESCRIBED', note: 'Smaller than shown' });
    assert.equal(ask.status, 201, JSON.stringify(ask.body));
    assert.equal((await call('POST', `/orders/${order.id}/returns`, customer, { reason: 'OTHER' })).status, 409, 'once');
    assert.equal((await call('POST', `/orders/${order.id}/returns`, owner, { reason: 'OTHER' })).status, 404);

    const list = (await call('GET', `/returns/by/shop/${shopId}?status=REQUESTED`, owner)).body.returns;
    assert.ok(list.some((r: any) => r.id === ask.body.id));
    assert.equal((await call('POST', `/returns/${ask.body.id}/received`, owner, {})).status, 409, 'approve first');
    assert.equal((await call('POST', `/returns/${ask.body.id}/decide`, owner, { approve: false })).status, 400, 'a decline needs a reason');
    assert.equal((await call('POST', `/returns/${ask.body.id}/decide`, owner, { approve: true })).status, 200);
    const mine = (await call('GET', `/orders/${order.id}/returns`, customer)).body;
    assert.equal(mine.request.status, 'APPROVED');
    assert.equal(mine.request.dropOff.name, 'Test Shop', 'where to bring it');

    const stock = (await prisma.shopProduct.findUniqueOrThrow({ where: { id: plainId } })).stockQuantity;
    const back = await call('POST', `/returns/${ask.body.id}/received`, owner, { restock: true });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.status, 'RECEIVED');
    assert.equal(back.body.refundJmd, d(order.totalPaidJmd).minus(customerShipping(order)).toFixed(2));
    assert.equal((await prisma.shopProduct.findUniqueOrThrow({ where: { id: plainId } })).stockQuantity, stock + 1);
    const legs = await legsOf(order.id);
    assert.equal(legs.DRIVER, d(order.driverFeeJmd).toFixed(2), 'the driver keeps their pay');
  });

  it('closes returns 7 days after delivery', async () => {
    const order = await paidOrder();
    await prisma.order.update({ where: { id: order.id }, data: { status: 'DELIVERED', deliveredAt: new Date(Date.now() - 8 * 24 * 3600_000) } });
    const res = await call('POST', `/orders/${order.id}/returns`, customer, { reason: 'CHANGED_MIND' });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /7 days/);
  });

  it('leaves a free-shipping seller paying for the delivery when the item is refunded', async () => {
    const order = await paidOrder(freeId);
    assert.ok(d(order.vendorShippingJmd).greaterThan(0), 'the shop paid the delivery');
    await prisma.order.update({ where: { id: order.id }, data: { driverId: driver.id, status: 'DELIVERED', deliveredAt: new Date() } });
    await prisma.$transaction((tx) => releaseEscrowForOrder(tx, order.id));
    const refund = () => call('POST', `/shop/${shopId}/orders/${order.id}/refund`, owner, { reason: 'Customer unhappy' });
    // The shop's balance has to cover the delivery it gave away.
    const short = await refund();
    assert.equal(short.status, 409);
    assert.match(short.body.error, /doesn’t cover the free delivery/);
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status, 'DELIVERED', 'nothing changed');
    // Another sale delivered: now there's enough to cover it.
    const other = await paidOrder();
    await prisma.order.update({ where: { id: other.id }, data: { driverId: driver.id, status: 'DELIVERED', deliveredAt: new Date() } });
    await prisma.$transaction((tx) => releaseEscrowForOrder(tx, other.id));
    const res = await refund();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const legs = await legsOf(order.id);
    assert.equal(legs.STORE, d(order.vendorShippingJmd).negated().toFixed(2), 'what it owes comes off its next withdrawal');
    assert.equal(d((await prisma.refund.findUniqueOrThrow({ where: { orderId: order.id } })).amountJmd).toFixed(2), d(order.totalPaidJmd).toFixed(2), 'the customer paid nothing for delivery, so gets it all back');
  });

  /** A delivered order with an approved return, as the customer would have it. */
  async function approvedReturn() {
    const order = await paidOrder();
    await prisma.order.update({ where: { id: order.id }, data: { driverId: driver.id, status: 'DELIVERED', deliveredAt: new Date() } });
    await prisma.$transaction((tx) => releaseEscrowForOrder(tx, order.id));
    const ask = await call('POST', `/orders/${order.id}/returns`, customer, { reason: 'DAMAGED' });
    await call('POST', `/returns/${ask.body.id}/decide`, owner, { approve: true });
    return { order, returnId: ask.body.id as string };
  }

  it('lets the customer pay for an IsleDash pickup of a return; the driver collects with their code', async () => {
    const { order, returnId } = await approvedReturn();
    const quote = await call('GET', `/returns/${returnId}/isledash-quote`, customer);
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
    assert.equal(quote.body.available, true);
    assert.equal((await call('GET', `/returns/${returnId}/isledash-quote`, owner)).status, 404);

    const booked = await call('POST', `/returns/${returnId}/isledash-pickup`, customer);
    assert.equal(booked.status, 201, JSON.stringify(booked.body));
    assert.equal(booked.body.feeJmd, quote.body.feeJmd);
    const tripId = booked.body.tripOrderId as string;
    assert.equal((await call('POST', `/returns/${returnId}/isledash-pickup`, customer)).body.tripOrderId, tripId, 'the same trip until it’s paid');
    // Return trips aren't orders: not in the customer's list, nor the seller's.
    assert.ok(!(await call('GET', '/orders/mine', customer)).body.some((o: any) => o.id === tripId));
    assert.ok(!(await call('GET', `/shop/${shopId}/orders`, owner)).body.some((o: any) => o.id === tripId));

    await payOrders(server, [tripId]);
    const trip = await prisma.order.findUniqueOrThrow({ where: { id: tripId } });
    assert.equal(trip.status, 'READY_FOR_PICKUP', 'nothing to pack');
    assert.ok(trip.pickupOfferedAt, 'offered to the seller’s drivers');
    const view = (await call('GET', `/orders/${order.id}/returns`, customer)).body.request;
    assert.equal(view.method, 'ISLEDASH_PICKUP');
    assert.match(view.pickup.code, /^\d{6}$/);

    // The driver sees it as a return to collect from the customer.
    const job = (await call('GET', '/dispatch/jobs', driver)).body.jobs.find((j: any) => j.id === tripId);
    assert.equal(job.isReturnTrip, true);
    assert.match(job.pickupAddress, /1 Main Street/);

    assert.equal((await call('POST', `/returns/${returnId}/received`, owner, {})).status, 409, 'not collected yet');
    const wrong = view.pickup.code === '000000' ? '111111' : '000000';
    assert.equal((await call('POST', `/dispatch/orders/${tripId}/collect-return`, driver, { code: wrong })).status, 400);
    const collected = await call('POST', `/dispatch/orders/${tripId}/collect-return`, driver, { code: view.pickup.code });
    assert.equal(collected.status, 200, JSON.stringify(collected.body));
    assert.equal(collected.body.status, 'PICKED_UP');
    assert.equal(collected.body.driverId, driver.id, 'collecting claims the job');

    const back = await call('POST', `/returns/${returnId}/received`, owner, {});
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const done = await prisma.order.findUniqueOrThrow({ where: { id: tripId } });
    assert.equal(done.status, 'DELIVERED');
    assert.equal((await legsOf(tripId)).DRIVER, d(trip.driverFeeJmd).toFixed(2), 'the driver is paid for the trip');
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status, 'REFUNDED', 'the customer gets the item cost back');
  });

  it('sends a return the driver couldn’t collect to IsleVendor to decide', async () => {
    const { returnId } = await approvedReturn();
    const tripId = (await call('POST', `/returns/${returnId}/isledash-pickup`, customer)).body.tripOrderId;
    await payOrders(server, [tripId]);
    await prisma.order.update({ where: { id: tripId }, data: { driverId: driver.id } });
    const failed = await call('POST', `/dispatch/orders/${tripId}/collect-failed`, driver, { reason: 'CUSTOMER_UNAVAILABLE' });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.ok((await call('GET', '/admin/settlements', admin)).body.orders.some((o: any) => o.id === tripId));
    const ruled = await call('POST', `/admin/orders/${tripId}/settle-failed`, admin, { payDriver: false, reason: 'Customer was home; refund the trip' });
    assert.equal(ruled.status, 200, JSON.stringify(ruled.body));
    assert.equal(d((await prisma.refund.findUniqueOrThrow({ where: { orderId: tripId } })).amountJmd).toFixed(2), d(failed.body.totalPaidJmd).toFixed(2), 'the trip refunded');
    // The customer can book again.
    assert.equal((await call('POST', `/returns/${returnId}/isledash-pickup`, customer)).status, 201);
  });
});
