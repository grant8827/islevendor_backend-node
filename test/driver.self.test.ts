import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { acceptDriver, api, createDriver, createLedgerAccount, createShop, createUser, ensurePlatformAccount, payOrders, prepareLabels, prisma, startServer, type TestServer, type TestUser } from './helpers.js';
import { periodStarts } from '../src/modules/driverApi/driverSelf.js';
import { env } from '../src/env.js';

// The IsleDash app's screens about the driver (modules/driverApi/driverSelf.ts):
// home figures, history and receipts, notifications, the vehicle.
describe('driver app: home, history, notifications', () => {
  let server: TestServer;
  let customer: TestUser, owner: TestUser, driver: TestUser, other: TestUser;
  let shopId: string, productId: string;
  let fee = '';

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });
  const d = (method: string, path: string, body?: unknown) => call(method, `/driver${path}`, driver, body);

  /** A paid order, delivered through the app: the driver's fee is credited. */
  async function deliveredOrder() {
    const res = await call('POST', '/orders/checkout', customer, {
      items: [{ kind: 'STORE', storeId: shopId, masterProductId: productId, quantity: 1 }],
      deliveryMethods: { [`shop:${shopId}`]: 'ISLEDASH' },
      deliveryAddress: '7 Customer Close',
      deliveryParish: 'St. Andrew',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = res.body.orders[0] as { id: string; driverFeeJmd: string };
    fee = Number(order.driverFeeJmd).toFixed(2);
    await payOrders(server, [order.id]);
    const labels = await prepareLabels(server, owner.token, order.id, [{ weightLb: 2 }]);
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/ready`, owner)).status, 200);
    assert.equal((await d('POST', `/deliveries/${order.id}/accept`)).status, 200);
    for (const l of labels) await d('POST', `/deliveries/${order.id}/pickup/scan`, { code: l.code });
    assert.equal((await d('POST', `/deliveries/${order.id}/pickup/confirm`)).status, 200);
    for (const l of labels) await d('POST', `/deliveries/${order.id}/delivery/scan`, { code: l.code });
    const { code } = (await call('GET', '/orders/mine', customer)).body.find((o: any) => o.id === order.id).deliveryCode;
    await d('POST', `/deliveries/${order.id}/recipient/verify`, { code });
    const strokes = [Array.from({ length: 12 }, (_, i) => [10 + i * 20, 60 + Math.sin(i) * 30 + Math.random() * 5])];
    const done = await d('POST', `/deliveries/${order.id}/complete`, { receivedByCustomer: true, signatureStrokes: { width: 300, height: 120, strokes }, signaturePoints: 12, statementVersion: '2026-12-02', confirmed: true });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    return order.id;
  }

  before(async () => {
    server = await startServer();
    await ensurePlatformAccount();
    [customer, owner] = await Promise.all([createUser('CUSTOMER'), createUser('STORE')]);
    await createLedgerAccount(owner.id, 'STORE');
    Object.assign(env, { WIPAY_API_KEY: 'test-wipay-key', ENABLE_WIPAY_WEBHOOKS: true, ENABLE_ESCROW_RELEASE: true });
    shopId = await createShop(owner.id);
    await call('PUT', `/shop/${shopId}/delivery-options`, owner, { offersIsleDash: true, offersSellerDelivery: false, offersPickup: false });
    productId = (await prisma.shopProduct.create({ data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Kettle', category: 'Home', priceJmd: 4000, stockQuantity: 20 } })).id;
    [driver, other] = await Promise.all([createDriver(), createDriver()]);
    await acceptDriver(driver, { shopId });
  });
  after(async () => {
    Object.assign(env, { WIPAY_API_KEY: '', ENABLE_WIPAY_WEBHOOKS: false, ENABLE_ESCROW_RELEASE: false });
    await server.close();
  });

  it('works out today, this week and this month in Jamaica time', () => {
    // Wednesday 2 Dec 2026, 02:00 UTC = Tuesday 1 Dec, 21:00 in Jamaica.
    const s = periodStarts(new Date('2026-12-02T02:00:00Z'));
    assert.equal(s.today.toISOString(), '2026-12-01T05:00:00.000Z');
    assert.equal(s.week.toISOString(), '2026-11-30T05:00:00.000Z', 'the Monday');
    assert.equal(s.month.toISOString(), '2026-12-01T05:00:00.000Z');
    const sunday = periodStarts(new Date('2026-12-06T18:00:00Z'));
    assert.equal(sunday.week.toISOString(), '2026-11-30T05:00:00.000Z');
  });

  it('counts a delivery in the home figures, history, receipt and notifications', async () => {
    const before = (await d('GET', '/summary')).body;
    const orderId = await deliveredOrder();

    const summary = await d('GET', '/summary');
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    assert.equal(Number(summary.body.earnings.todayJmd) - Number(before.earnings.todayJmd), Number(fee));
    assert.equal(summary.body.deliveries.today - before.deliveries.today, 1);
    assert.ok(Number(summary.body.balance.availableJmd) >= Number(fee));
    assert.equal(summary.body.suspended, null);

    const history = await d('GET', '/history?status=delivered');
    const row = history.body.items.find((i: any) => i.id === orderId);
    assert.ok(row, 'in the history');
    assert.equal(row.earnedJmd, fee);
    assert.equal(row.area, 'St. Andrew');
    assert.match(row.receiptNumber, /^POD-/);
    assert.equal(row.packageCount, 1);
    assert.ok(!('deliveryAddress' in row), 'the area only');
    assert.ok(!(await d('GET', '/history?status=failed')).body.items.some((i: any) => i.id === orderId));
    assert.ok(!(await d('GET', '/history?from=2020-01-01&to=2020-01-31')).body.items.some((i: any) => i.id === orderId));
    assert.equal((await d('GET', '/history?from=yesterday')).status, 400);

    const receipt = await d('GET', `/history/${orderId}/receipt`);
    assert.equal(receipt.status, 200);
    assert.equal(receipt.body.proof.receiptNumber, row.receiptNumber);
    assert.equal(receipt.body.proof.recipientName, 'Test CUSTOMER');
    assert.ok(!('signaturePng' in receipt.body.proof), 'no signature image');
    assert.equal(receipt.body.earnedJmd, fee);
    // Another driver can't see it.
    assert.equal((await call('GET', `/driver/history/${orderId}/receipt`, other)).status, 404);
    assert.equal((await d('GET', `/history/${randomUUID()}/receipt`)).status, 404);

    const feed = (await d('GET', '/notifications')).body.items;
    assert.ok(feed.some((n: any) => n.kind === 'EARNING' && n.orderId === orderId && n.title === `You earned J$${Number(fee).toLocaleString('en-JM', { maximumFractionDigits: 2 })}`));
  });

  it('warns about a document about to expire, and a suspension', async () => {
    await prisma.driverProfile.update({ where: { userId: other.id }, data: { licenseExpiry: new Date(Date.now() + 3 * 86_400_000), suspendedAt: new Date(), suspendedReason: 'Too many failed deliveries' } });
    const feed = (await call('GET', '/driver/notifications', other)).body.items;
    assert.ok(feed.some((n: any) => n.kind === 'DOCUMENT' && /licence expires in 3 days/.test(n.title)));
    assert.ok(feed.some((n: any) => n.kind === 'ACCOUNT' && n.body === 'Too many failed deliveries'));
    const summary = (await call('GET', '/driver/summary', other)).body;
    assert.equal(summary.suspended.reason, 'Too many failed deliveries');
    assert.equal(summary.earnings.todayJmd, '0.00');
  });

  it('reads and updates the vehicle through the app’s paths', async () => {
    const v = await d('GET', '/vehicle');
    assert.equal(v.status, 200);
    assert.ok(Array.isArray(v.body.vehicleTypes));
    const put = await d('PUT', '/vehicle', { vehicleType: 'CARGO_VAN', vehicleMake: 'Toyota', vehicleModel: 'Hiace', vehicleYear: 2019, licensePlate: 'PB 1234', hasColdBox: false, vehicleMaxWeightLb: null, vehicleMaxLengthIn: null, vehicleMaxWidthIn: null, vehicleMaxHeightIn: null });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.vehicleModel, 'Hiace');
    assert.equal((await d('PUT', '/vehicle', { vehicleType: 'SPACESHIP' })).status, 400);
    assert.equal((await d('GET', '/document-alerts')).status, 200);
  });

  it('is for drivers only', async () => {
    for (const path of ['/summary', '/history', '/notifications']) assert.equal((await call('GET', `/driver${path}`, customer)).status, 403);
  });
});
