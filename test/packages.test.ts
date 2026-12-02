import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { acceptDriver, api, createDriver, createShop, createUser, prepareLabels, prisma, startServer, type TestServer, type TestUser } from './helpers.js';

// Shipments and packages (lib/packages.ts, modules/packages/packages.routes.ts):
// tracking numbers, labels, the ready gate, scanning every box at pickup and
// at the door, and the exceptions an admin approves.
describe('shipment packages', () => {
  let server: TestServer;
  let customer: TestUser, owner: TestUser, admin: TestUser, driver: TestUser, otherDriver: TestUser;
  let shopId: string, productId: string;

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });
  const scan = (user: TestUser, code: string, extra: Record<string, unknown> = {}) => call('POST', '/dispatch/scan', user, { code, ...extra });

  /** A paid IsleDash order being packed: 2 × a 2 lb product in a 0.5 lb box. */
  async function packingOrder(data: { deliveryWeightLb?: number } = {}) {
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        shopId,
        status: 'PACKING',
        totalPaidJmd: '5000.00',
        wholesaleTotalJmd: '0',
        resellerMarginJmd: '4000.00',
        driverFeeJmd: '300.00',
        platformCommissionJmd: '100.00',
        deliveryAddress: '12 Test Lane, Kingston',
        deliveryWeightLb: data.deliveryWeightLb ?? null,
        items: { create: { shopProductId: productId, title: 'Desk fan', quantity: 2, goodsTotalJmd: '4000.00', wholesaleTotalJmd: '0', resellerMarginJmd: '4000.00', platformCommissionJmd: '0' } },
      },
    });
    return order.id;
  }

  /** An order marked ready with two labelled packages; returns its labels. */
  async function readyOrder() {
    const orderId = await packingOrder();
    const labels = await prepareLabels(server, owner.token, orderId, [{ weightLb: 3 }, { weightLb: 2 }]);
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/ready`, owner)).status, 200);
    return { orderId, labels };
  }

  before(async () => {
    server = await startServer();
    [customer, owner, admin] = await Promise.all([createUser('CUSTOMER'), createUser('STORE'), createUser('ADMIN')]);
    shopId = await createShop(owner.id);
    productId = (
      await prisma.shopProduct.create({
        data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Desk fan', category: 'Home', priceJmd: 2000, stockQuantity: 9, weightLb: 2, packagingWeightLb: 0.5, packageLengthIn: 14, packageWidthIn: 10, packageHeightIn: 8, isFragile: true },
      })
    ).id;
    [driver, otherDriver] = await Promise.all([createDriver(), createDriver()]);
    await acceptDriver(driver, { shopId });
    await acceptDriver(otherDriver, { shopId });
  });

  after(() => server.close());

  it('suggests a package per line, then numbers the shipment and every package', async () => {
    const orderId = await packingOrder();
    const first = await call('GET', `/dispatch/orders/${orderId}/packages`, owner);
    assert.equal(first.status, 200);
    assert.equal(first.body.shipmentNumber, null);
    assert.deepEqual(
      { weightLb: first.body.suggested[0].weightLb, lengthIn: first.body.suggested[0].lengthIn, isFragile: first.body.suggested[0].isFragile, contents: first.body.suggested[0].contents },
      { weightLb: 5, lengthIn: 14, isFragile: true, contents: '2 × Desk fan' },
    );

    assert.equal((await call('PUT', `/dispatch/orders/${orderId}/packages`, owner, { packages: [] })).status, 400);
    assert.equal((await call('PUT', `/dispatch/orders/${orderId}/packages`, owner, { packages: [{ weightLb: -1 }] })).status, 400);
    const saved = await call('PUT', `/dispatch/orders/${orderId}/packages`, owner, { packages: [{ weightLb: 2.5 }, { weightLb: 2.5, isFragile: true }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.match(saved.body.shipmentNumber, /^ISD-\d{8}$/);
    assert.deepEqual(
      saved.body.packages.map((p: any) => p.trackingNumber),
      [`${saved.body.shipmentNumber}-01`, `${saved.body.shipmentNumber}-02`],
    );

    // Taking a box out and adding another never reuses its number.
    const again = await call('PUT', `/dispatch/orders/${orderId}/packages`, owner, { packages: [{ sequence: 1, weightLb: 2.5 }, { weightLb: 2.5 }] });
    assert.deepEqual(again.body.packages.map((p: any) => p.sequence), [1, 3]);

    // The customer sees tracking numbers and progress, not what's in which box.
    const mine = await call('GET', `/dispatch/orders/${orderId}/packages`, customer);
    assert.equal(mine.status, 200);
    assert.equal(mine.body.packages[0].trackingNumber, `${saved.body.shipmentNumber}-01`);
    assert.equal(mine.body.packages[0].contents, undefined);
    assert.equal(mine.body.scans, undefined);
    assert.equal((await call('GET', `/dispatch/orders/${orderId}/packages`, await createUser('CUSTOMER'))).status, 404);
    assert.equal((await call('PUT', `/dispatch/orders/${orderId}/packages`, await createUser('STORE'), { packages: [{ weightLb: 1 }] })).status, 403);
  });

  it('won’t mark an IsleDash order ready until every label is printed and attached', async () => {
    const orderId = await packingOrder();
    const ready = () => call('POST', `/dispatch/orders/${orderId}/ready`, owner);
    assert.match((await ready()).body.error, /packages/);
    await call('PUT', `/dispatch/orders/${orderId}/packages`, owner, { packages: [{ weightLb: 0 }] });
    assert.match((await call('POST', `/dispatch/orders/${orderId}/labels`, owner)).body.error, /weight/);
    await call('PUT', `/dispatch/orders/${orderId}/packages`, owner, { packages: [{ sequence: 1, weightLb: 5 }] });
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/labels-attached`, owner, { confirmed: true })).status, 409, 'nothing printed yet');
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/labels`, owner)).status, 200);
    assert.match((await ready()).body.error, /attached/);
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/labels-attached`, owner, {})).status, 400);
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/labels-attached`, owner, { confirmed: true })).status, 200);
    assert.equal((await ready()).status, 200);
    const [pkg] = await prisma.orderPackage.findMany({ where: { orderId } });
    assert.equal(pkg.status, 'READY_FOR_PICKUP');
    assert.equal((await call('PUT', `/dispatch/orders/${orderId}/packages`, owner, { packages: [{ weightLb: 9 }] })).status, 409, 'too late to change');
  });

  it('prints an opaque code, the same each time; replacing a label kills the old one', async () => {
    const orderId = await packingOrder();
    await call('PUT', `/dispatch/orders/${orderId}/packages`, owner, { packages: [{ weightLb: 5, handlingNote: 'This side up' }] });
    const first = await call('POST', `/dispatch/orders/${orderId}/labels`, owner);
    const [label] = first.body.labels;
    assert.ok(!label.code.includes(orderId.slice(0, 8)) && !label.code.includes(label.trackingNumber));
    assert.equal(first.body.to.name.length > 0, true);
    assert.equal(JSON.stringify(first.body).includes('Jmd'), false, 'no prices on a label');
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/labels`, owner)).body.labels[0].code, label.code, 'reprinting is the same label');
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/labels`, await createUser('STORE'))).status, 403);

    assert.equal((await call('POST', `/dispatch/packages/${label.packageId}/replace-label`, owner, {})).status, 400, 'needs a reason');
    const replaced = await call('POST', `/dispatch/packages/${label.packageId}/replace-label`, owner, { reason: 'Torn in the rain' });
    assert.equal(replaced.status, 200);
    assert.notEqual(replaced.body.labels[0].code, label.code);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'package.label_replaced', targetId: label.packageId } }));

    const stale = await scan(driver, label.code);
    assert.equal(stale.status, 403);
    const event = await prisma.packageScanEvent.findFirst({ where: { actorId: driver.id, result: 'REJECTED' }, orderBy: { createdAt: 'desc' } });
    assert.ok(event, 'rejected scans are recorded');
    assert.equal((await scan(driver, 'not a label')).status, 400);
  });

  it('holds packages bigger than the quote until an admin approves', async () => {
    const orderId = await packingOrder({ deliveryWeightLb: 5 });
    await prepareLabels(server, owner.token, orderId, [{ weightLb: 5.4 }]);
    const within = await call('GET', `/dispatch/orders/${orderId}/packages`, owner);
    assert.equal(within.body.exceedsQuote, null, 'a little over is fine');

    await prepareLabels(server, owner.token, orderId, [{ sequence: 1, weightLb: 20 }]);
    const over = await call('GET', `/dispatch/orders/${orderId}/packages`, owner);
    assert.match(over.body.exceedsQuote, /20 lb/);
    assert.match((await call('POST', `/dispatch/orders/${orderId}/ready`, owner)).body.error, /approve/);
    assert.equal((await call('POST', `/admin/orders/${orderId}/packages/approve`, owner, { reason: 'Seller says fine' })).status, 403);
    assert.equal((await call('POST', `/admin/orders/${orderId}/packages/approve`, admin, { reason: 'ok' })).status, 400);
    assert.equal((await call('POST', `/admin/orders/${orderId}/packages/approve`, admin, { reason: 'Seller covers the extra; agreed by phone' })).status, 200);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'shipment.package_override_approved', targetId: orderId } }));
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/ready`, owner)).status, 200);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    assert.equal(Number(order.packedWeightLb), 20, 'vehicle matching uses what was packed');
  });

  it('has the driver scan every package, then confirm pickup; a retried scan counts once', async () => {
    const { orderId, labels } = await readyOrder();
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/scan-pickup`, driver, { token: 'x' })).status, 409, 'the old one-label scan won’t do');

    const first = await scan(driver, labels[0].code, { clientEventId: 'scan-event-0001', latitude: 18.01, longitude: -76.79 });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.result, 'ACCEPTED');
    assert.equal(first.body.scanType, 'PICKUP');
    assert.deepEqual(first.body.progress, { total: 2, scanned: 1 });
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).driverId, driver.id, 'the first scan claims the job');

    const replay = await scan(driver, labels[0].code, { clientEventId: 'scan-event-0001' });
    assert.equal(replay.body.replayed, true);
    assert.equal((await scan(driver, labels[0].code)).body.result, 'DUPLICATE');
    assert.equal(await prisma.packageScanEvent.count({ where: { actorId: driver.id, clientEventId: 'scan-event-0001' } }), 1);

    assert.equal((await scan(otherDriver, labels[1].code)).status, 403, 'another driver has it');
    const early = await call('POST', `/dispatch/orders/${orderId}/confirm-pickup`, driver);
    assert.equal(early.status, 409);
    assert.match(early.body.error, new RegExp(labels[1].trackingNumber));

    assert.deepEqual((await scan(driver, labels[1].code)).body.progress, { total: 2, scanned: 2 });
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/confirm-pickup`, otherDriver)).status, 404);
    const confirmed = await call('POST', `/dispatch/orders/${orderId}/confirm-pickup`, driver);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.status, 'PICKED_UP');
    const packages = await prisma.orderPackage.findMany({ where: { orderId } });
    assert.ok(packages.every((p) => p.status === 'PICKED_UP' && p.pickedUpAt));
    const seen = await call('GET', `/dispatch/orders/${orderId}/packages`, owner);
    assert.equal(seen.body.driver.verified, true);
    assert.ok(seen.body.scans.some((s: any) => s.latitude === 18.01));
  });

  it('needs every package scanned at the door before delivery', async () => {
    const { orderId, labels } = await readyOrder();
    for (const l of labels) await scan(driver, l.code);
    await call('POST', `/dispatch/orders/${orderId}/confirm-pickup`, driver);

    const proof = { proofOfDeliveryImageUrl: 'https://example.com/p.jpg', proofType: 'PACKAGE_WITH_RECIPIENT', confirmed: true };
    const deliver = () => call('POST', `/dispatch/orders/${orderId}/delivered`, driver, proof);
    const at = await scan(driver, labels[0].code);
    assert.equal(at.body.scanType, 'DELIVERY');
    const early = await deliver();
    assert.equal(early.status, 409);
    assert.match(early.body.error, new RegExp(labels[1].trackingNumber));

    await scan(driver, labels[1].code);
    assert.equal((await deliver()).status, 200);
    const packages = await prisma.orderPackage.findMany({ where: { orderId } });
    assert.ok(packages.every((p) => p.status === 'DELIVERED' && p.deliveredAt));
    assert.equal((await scan(driver, labels[0].code)).status, 409, 'nothing left to scan');

    const mine = (await call('GET', '/orders/mine', customer)).body.find((o: any) => o.id === orderId);
    assert.equal(mine.packages.length, 2);
    assert.equal(mine.packages[0].status, 'DELIVERED');
    assert.equal(mine.packages[0].labelCodeHash, undefined);
  });

  it('lets a held package block pickup until it’s sorted, or an admin takes it out', async () => {
    const { orderId, labels } = await readyOrder();
    await scan(driver, labels[0].code);
    const held = await call('POST', `/dispatch/packages/${labels[1].packageId}/exception`, driver, { reason: 'DAMAGED', note: 'Box crushed' });
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal((await call('POST', `/dispatch/packages/${labels[1].packageId}/exception`, otherDriver, { reason: 'MISSING' })).status, 404);
    assert.match((await scan(driver, labels[1].code)).body.error, /held/);
    assert.equal((await call('POST', `/dispatch/orders/${orderId}/confirm-pickup`, driver)).status, 409);

    // Only an admin can take a package out so the rest can go.
    assert.equal((await call('POST', `/admin/packages/${labels[1].packageId}/cancel`, owner, { reason: 'Customer agreed' })).status, 403);
    assert.equal((await call('POST', `/admin/packages/${labels[1].packageId}/cancel`, admin, { reason: 'Damaged; seller refunds this item' })).status, 200);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'package.cancelled', targetId: labels[1].packageId } }));
    assert.equal((await scan(driver, labels[1].code)).status, 403, 'a cancelled label stops scanning');
    assert.equal((await call('POST', `/admin/packages/${labels[0].packageId}/cancel`, admin, { reason: 'Trying the last one' })).status, 409, 'not the only package left');

    const confirmed = await call('POST', `/dispatch/orders/${orderId}/confirm-pickup`, driver);
    assert.equal(confirmed.status, 200);
    const [kept, cancelled] = await prisma.orderPackage.findMany({ where: { orderId }, orderBy: { sequence: 'asc' } });
    assert.equal(kept.status, 'PICKED_UP');
    assert.equal(cancelled.status, 'CANCELLED', 'never marked picked up');
  });

  it('lets the seller sort a held package so it can go again', async () => {
    const { labels } = await readyOrder();
    await call('POST', `/dispatch/packages/${labels[0].packageId}/exception`, owner, { reason: 'MISSING' });
    assert.equal((await call('POST', `/dispatch/packages/${labels[0].packageId}/resolve`, owner, { reason: 'Found it behind the counter' })).status, 200);
    assert.equal((await scan(driver, labels[0].code)).body.result, 'ACCEPTED');
  });
});
