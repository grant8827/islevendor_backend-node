import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { acceptDriver, api, createDriver, createShop, createUser, createWarehouse, prepareLabels, prisma, startServer, type TestServer, type TestUser } from './helpers.js';
import { runDuePickupOffers } from '../src/lib/pickupScheduler.js';

// Seller logistics (lib/logistics.ts, modules/logistics): pickup locations,
// packaging templates, a business's own couriers, and pickup scheduling.
describe('seller logistics', () => {
  let server: TestServer;
  let owner: TestUser, customer: TestUser, stranger: TestUser, driver: TestUser;
  let shopId: string, productId: string;

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });
  const base = () => `/logistics/shop/${shopId}`;
  const kingston = { name: 'Main shop', addressLine: '12 Hope Road', town: 'Kingston 6', parish: 'St. Andrew', latitude: 18.02, longitude: -76.77 };

  async function packingOrder(data: Record<string, unknown> = {}) {
    return (
      await prisma.order.create({
        data: {
          customerId: customer.id,
          shopId,
          status: 'PACKING',
          totalPaidJmd: '3000.00',
          wholesaleTotalJmd: '0',
          resellerMarginJmd: '2500.00',
          driverFeeJmd: '300.00',
          platformCommissionJmd: '100.00',
          deliveryAddress: '1 Customer Lane',
          deliveryParish: 'St. Ann',
          deliveryWeightLb: 12,
          deliveryDistanceKm: 80,
          items: { create: { shopProductId: productId, title: 'Lamp', quantity: 1, goodsTotalJmd: '2500.00', wholesaleTotalJmd: '0', resellerMarginJmd: '2500.00', platformCommissionJmd: '0' } },
          ...data,
        },
      })
    ).id;
  }

  before(async () => {
    server = await startServer();
    [owner, customer, stranger] = await Promise.all([createUser('STORE'), createUser('CUSTOMER'), createUser('STORE')]);
    shopId = await createShop(owner.id);
    productId = (await prisma.shopProduct.create({ data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Lamp', category: 'Home', priceJmd: 2500, stockQuantity: 9, weightLb: 12 } })).id;
    driver = await createDriver();
    await acceptDriver(driver, { shopId });
  });

  after(() => server.close());

  it('keeps a business’s pickup locations, one default at a time, for the business only', async () => {
    assert.equal((await call('POST', `${base()}/pickup-locations`, stranger, kingston)).status, 403);
    assert.equal((await call('POST', `${base()}/pickup-locations`, owner, { ...kingston, latitude: 40 })).status, 400, 'a pin outside Jamaica');
    const first = await call('POST', `${base()}/pickup-locations`, owner, { ...kingston, isDefault: true });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await call('POST', `${base()}/pickup-locations`, owner, { ...kingston, name: 'Ocho Rios depot', addressLine: '3 Main St', parish: 'St. Ann', isDefault: true, latitude: null, longitude: null });
    assert.equal(second.status, 201);
    const list = (await call('GET', `${base()}/pickup-locations`, owner)).body;
    assert.deepEqual(list.map((l: any) => [l.name, l.isDefault]), [['Ocho Rios depot', true], ['Main shop', false]]);
    assert.equal((await call('PUT', `/logistics/pickup-locations/${first.body.id}`, stranger, kingston)).status, 403);
    assert.equal((await call('PUT', `/logistics/pickup-locations/${first.body.id}`, owner, { ...kingston, isDefault: true })).status, 200);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'logistics.pickup-locations_changed', targetId: first.body.id } }));

    // A product can ship from one of the shop's own locations only.
    assert.equal((await call('PATCH', `/shop/products/${productId}`, owner, { pickupLocationId: first.body.id })).status, 200);
    const otherShop = await createShop(stranger.id);
    const theirs = await call('POST', `/logistics/shop/${otherShop}/pickup-locations`, stranger, kingston);
    assert.equal((await call('PATCH', `/shop/products/${productId}`, owner, { pickupLocationId: theirs.body.id })).status, 400);
  });

  it('lets warehouse staff read logistics settings but not change them', async () => {
    const wOwner = await createUser('WAREHOUSE');
    const warehouseId = await createWarehouse(wOwner.id);
    const staff = await createUser('WAREHOUSE');
    await prisma.warehouseMember.create({ data: { warehouseId, userId: staff.id, role: 'STAFF' } });
    const box = { name: 'Medium box', packageType: 'MEDIUM_BOX', emptyWeightLb: 0.8, lengthIn: 16, widthIn: 12, heightIn: 10, maxWeightLb: 30 };
    assert.equal((await call('POST', `/logistics/warehouse/${warehouseId}/packaging-templates`, staff, box)).status, 403);
    assert.equal((await call('POST', `/logistics/warehouse/${warehouseId}/packaging-templates`, wOwner, box)).status, 201);
    const read = await call('GET', `/logistics/warehouse/${warehouseId}/packaging-templates`, staff);
    assert.equal(read.status, 200);
    assert.equal(read.body[0].name, 'Medium box');
  });

  it('works out what a saved courier charges, by its own rates', async () => {
    const add = (body: Record<string, unknown>) => call('POST', `${base()}/couriers`, owner, { companyName: 'Knutsford Express', ...body });
    assert.equal((await add({ rateMethod: 'FIXED' })).status, 400, 'a fixed fee needs the fee');
    assert.equal((await add({ rateMethod: 'FIXED', fixedFeeJmd: 900, trackingUrlTemplate: 'https://k.example/track' })).status, 400, 'the link needs {tracking}');
    assert.equal((await add({ rateMethod: 'FIXED', fixedFeeJmd: 900, trackingUrlTemplate: 'javascript:alert(1){tracking}' })).status, 400);
    const byWeight = await add({ rateMethod: 'WEIGHT', fixedFeeJmd: 500, includedWeightLb: 10, perLbJmd: 100, parishes: ['St. Ann', 'Kingston'], trackingUrlTemplate: 'https://k.example/t?n={tracking}', isDefault: true });
    assert.equal(byWeight.status, 201, JSON.stringify(byWeight.body));
    const quote = (body: Record<string, unknown>) => call('POST', `/logistics/couriers/${byWeight.body.id}/quote`, owner, body);
    assert.deepEqual((await quote({ weightLb: 12, parish: 'St. Ann' })).body, { feeJmd: '700.00', reason: null });
    assert.match((await quote({ weightLb: 12, parish: 'Portland' })).body.reason, /doesn’t deliver to Portland/);
    const byParish = await add({ companyName: 'Island Couriers', rateMethod: 'PARISH', parishFees: { 'St. Ann': 1200 } });
    assert.equal((await call('POST', `/logistics/couriers/${byParish.body.id}/quote`, owner, { parish: 'St. Ann' })).body.feeJmd, '1200.00');
    assert.equal((await call('POST', `/logistics/couriers/${byParish.body.id}/quote`, stranger, { parish: 'St. Ann' })).status, 403);

    // Sending an order with it fills in the tracking link from the pattern.
    const orderId = await packingOrder({ deliveryMethod: 'SELLER_DELIVERY' });
    const quotes = await call('GET', `/dispatch/orders/${orderId}/courier-quotes`, owner);
    assert.equal(quotes.body.quotes.find((q: any) => q.companyName === 'Knutsford Express').feeJmd, '700.00');
    const sent = await call('PUT', `/dispatch/orders/${orderId}/courier`, owner, { courierName: 'Knutsford Express', courierProviderId: byWeight.body.id, trackingNumber: 'KE 12/34' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.trackingUrl, 'https://k.example/t?n=KE%2012%2F34');
    const theirs = await call('POST', `/logistics/shop/${await createShop(stranger.id)}/couriers`, stranger, { companyName: 'X', rateMethod: 'CUSTOM' });
    assert.equal((await call('PUT', `/dispatch/orders/${orderId}/courier`, owner, { courierName: 'X', courierProviderId: theirs.body.id })).status, 400);
  });

  it('holds a scheduled pickup until its window opens, then offers it', async () => {
    const orderId = await packingOrder();
    await prepareLabels(server, owner.token, orderId, [{ weightLb: 12 }]);
    const start = new Date(Date.now() + 2 * 3600_000);
    const end = new Date(start.getTime() + 2 * 3600_000);
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/ready`, owner, { when: 'SCHEDULED', windowStart: start, windowEnd: start })).status, 400, 'the window has to end after it starts');
    const ready = await call('POST', `/dispatch/orders/${orderId}/ready`, owner, { when: 'SCHEDULED', windowStart: start, windowEnd: end, contactName: 'Andre', contactPhone: '876-555-0101', notes: 'Ring the side bell' });
    assert.equal(ready.status, 200, JSON.stringify(ready.body));
    assert.equal(ready.body.dispatched, false);
    assert.match(ready.body.reason, /Scheduled/);

    let order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    assert.equal(order.pickupOfferedAt, null);
    const product = await prisma.shopProduct.findUniqueOrThrow({ where: { id: productId } });
    assert.equal(order.pickupLocationId, product.pickupLocationId, 'collected where the product ships from');

    // The driver sees where, when and who.
    const board = (await call('GET', '/dispatch/jobs', driver)).body.jobs.find((j: any) => j.id === orderId);
    assert.equal(new Date(board.pickupWindowStart).getTime(), start.getTime());
    assert.match(board.pickupAddress, /Main shop — 12 Hope Road/);

    await runDuePickupOffers(new Date());
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).pickupOfferedAt, null, 'not yet');
    await runDuePickupOffers(new Date(start.getTime() - 60_000));
    order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    assert.ok(order.pickupOfferedAt, 'offered as the window opens');
    const offeredAt = order.pickupOfferedAt.getTime();
    await runDuePickupOffers(new Date(start.getTime()));
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).pickupOfferedAt!.getTime(), offeredAt, 'offered once');
  });

  it('lets the business reschedule or take a pickup back until a package is scanned', async () => {
    const orderId = await packingOrder();
    const [label] = await prepareLabels(server, owner.token, orderId, [{ weightLb: 12 }]);
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/ready`, owner)).status, 200);
    assert.ok((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).pickupOfferedAt, 'ready now goes straight out');

    const start = new Date(Date.now() + 24 * 3600_000);
    const moved = await call('PUT', `/dispatch/orders/${orderId}/pickup`, owner, { when: 'SCHEDULED', windowStart: start, windowEnd: new Date(start.getTime() + 3600_000) });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.order.pickupOfferedAt, null, 'held again until the new window');
    assert.equal((await call('PUT', `/dispatch/orders/${orderId}/pickup`, stranger, { when: 'NOW' })).status, 403);

    const back = await call('POST', `/dispatch/orders/${orderId}/cancel-pickup`, owner);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { packages: true } });
    assert.equal(order.status, 'PACKING');
    assert.equal(order.packages[0].status, 'LABEL_GENERATED');
    assert.equal(order.labelsAttachedAt !== null, true, 'the labels are still on the boxes');

    // Once the driver is scanning, it's too late.
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/ready`, owner)).status, 200);
    assert.equal((await call('POST', '/dispatch/scan', driver, { code: label.code })).status, 200);
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/cancel-pickup`, owner)).status, 409);
    const mine = (await call('GET', '/drivers/me/deliveries', driver)).body.inProgress.find((o: any) => o.id === orderId);
    assert.match(mine.pickupAddress, /Main shop/);
  });
});
