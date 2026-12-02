import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { acceptDriver, api, createDriver, createShop, createUser, prepareLabels, prisma, startServer, type TestServer, type TestUser } from './helpers.js';

// Admin → Deliveries (modules/admin/deliveries.routes.ts): live deliveries,
// taking a job off a driver, suspending drivers, every return.
describe('admin deliveries', () => {
  let server: TestServer;
  let admin: TestUser, customer: TestUser, owner: TestUser, driver: TestUser;
  let shopId: string;
  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });

  async function readyOrder() {
    const order = await prisma.order.create({
      data: { customerId: customer.id, shopId, status: 'PACKING', totalPaidJmd: '3000', wholesaleTotalJmd: '0', resellerMarginJmd: '2500', driverFeeJmd: '300', platformCommissionJmd: '100', deliveryAddress: '7 Customer Close' },
    });
    const labels = await prepareLabels(server, owner.token, order.id, [{ weightLb: 2 }]);
    await call('POST', `/dispatch/orders/${order.id}/ready`, owner);
    return { orderId: order.id, labels };
  }

  before(async () => {
    server = await startServer();
    [admin, customer, owner] = await Promise.all([createUser('ADMIN'), createUser('CUSTOMER'), createUser('STORE')]);
    shopId = await createShop(owner.id);
    driver = await createDriver();
    await acceptDriver(driver, { shopId });
  });
  after(() => server.close());

  it('lists live deliveries and can take a job off a driver, with a reason', async () => {
    const { orderId } = await readyOrder();
    await call('POST', `/dispatch/orders/${orderId}/accept`, driver);
    assert.equal((await call('GET', '/admin/deliveries', owner)).status, 403);
    const list = (await call('GET', '/admin/deliveries?view=active', admin)).body.orders;
    const row = list.find((o: any) => o.id === orderId);
    assert.equal(row.driver.id, driver.id);
    assert.equal(row.packageCount, 1);
    assert.equal(row.packagesScanned, 0);

    assert.equal((await call('POST', `/admin/orders/${orderId}/unassign`, admin, { reason: 'x' })).status, 400);
    assert.equal((await call('POST', `/admin/orders/${orderId}/unassign`, admin, { reason: 'Driver not answering' })).status, 200);
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).driverId, null);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'dispatch.driver_unassigned', targetId: orderId } }));
  });

  it('suspends a driver: jobs not collected go back, deliveries in hand can be finished', async () => {
    const waiting = await readyOrder();
    const inHand = await readyOrder();
    await call('POST', `/dispatch/orders/${waiting.orderId}/accept`, driver);
    await call('POST', '/dispatch/scan', driver, { code: inHand.labels[0].code });
    await call('POST', `/dispatch/orders/${inHand.orderId}/confirm-pickup`, driver);

    const res = await call('POST', `/admin/drivers/${driver.id}/suspend`, admin, { reason: 'Customer complaints under review' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.releasedJobs, 1);
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: waiting.orderId } })).driverId, null);
    assert.equal((await call('GET', '/driver/deliveries/available', driver)).status, 403, 'no new jobs');
    const atDoor = await call('POST', '/dispatch/scan', driver, { code: inHand.labels[0].code });
    assert.equal(atDoor.status, 200, 'still finishes what’s in hand');
    assert.equal(atDoor.body.scanType, 'DELIVERY');

    const drivers = (await call('GET', '/admin/drivers?status=suspended', admin)).body.drivers;
    assert.ok(drivers.some((dr: any) => dr.userId === driver.id && dr.deliveriesInHand === 1));
    assert.equal((await call('POST', `/admin/drivers/${driver.id}/reactivate`, admin, { reason: 'Review cleared them' })).status, 200);
    assert.equal((await call('GET', '/driver/deliveries/available', driver)).status, 200);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'driver.reactivated' } }));
  });

  it('lists every return', async () => {
    const order = await prisma.order.create({
      data: { customerId: customer.id, shopId, status: 'DELIVERED', deliveredAt: new Date(), totalPaidJmd: '3000', wholesaleTotalJmd: '0', resellerMarginJmd: '2500', driverFeeJmd: '300', platformCommissionJmd: '100', deliveryAddress: '7 Customer Close' },
    });
    await call('POST', `/orders/${order.id}/returns`, customer, { reason: 'WRONG_ITEM' });
    const all = (await call('GET', '/admin/returns?status=REQUESTED', admin)).body.returns;
    assert.ok(all.some((r: any) => r.orderId === order.id));
  });
});
