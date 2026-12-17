import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { acceptDriver, api, createDriver, createShop, createUser, prepareLabels, prisma, startServer, type TestServer, type TestUser } from './helpers.js';

// The IsleDash app's API (modules/driverApi): a whole delivery through it,
// giving a job back, offline sync, location, and the OpenAPI contract.
describe('driver app API', () => {
  let server: TestServer;
  let customer: TestUser, owner: TestUser, driver: TestUser;
  let shopId: string;

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });
  const d = (method: string, path: string, body?: unknown) => call(method, `/driver${path}`, driver, body);

  async function readyOrder() {
    const order = await prisma.order.create({
      data: { customerId: customer.id, shopId, status: 'PACKING', totalPaidJmd: '3000', wholesaleTotalJmd: '0', resellerMarginJmd: '2500', driverFeeJmd: '300', platformCommissionJmd: '100', deliveryAddress: '7 Customer Close' },
    });
    const labels = await prepareLabels(server, owner.token, order.id, [{ weightLb: 2 }, { weightLb: 3 }]);
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/ready`, owner)).status, 200);
    return { orderId: order.id, labels };
  }

  before(async () => {
    server = await startServer();
    [customer, owner] = await Promise.all([createUser('CUSTOMER'), createUser('STORE')]);
    shopId = await createShop(owner.id);
    driver = await createDriver();
    await acceptDriver(driver, { shopId });
  });
  after(() => server.close());

  it('publishes its contract, and every path in it answers', async () => {
    const spec = (await call('GET', '/driver/openapi.json')).body;
    assert.equal(spec.openapi, '3.0.3');
    const paths = Object.keys(spec.paths);
    assert.ok(paths.includes('/deliveries/sync') && paths.includes('/deliveries/{id}/complete'));
    const fakeId = randomUUID();
    // The check below can tell a missing route: a made-up one fails it.
    const missing = await fetch(`${server.baseUrl}/api/driver/no-such-route`, { headers: { Authorization: `Bearer ${driver.token}` } });
    assert.ok(missing.status === 404 && /Cannot GET/.test(await missing.text()));
    for (const path of paths) {
      for (const method of Object.keys(spec.paths[path])) {
        const res = await fetch(`${server.baseUrl}/api/driver${path.replace('{id}', fakeId)}`, {
          method: method.toUpperCase(),
          headers: { Authorization: `Bearer ${driver.token}`, 'Content-Type': 'application/json' },
          body: method === 'get' ? undefined : '{}',
        });
        // An unknown route is Express's plain "Cannot …" page; every route here answers in JSON.
        const body = await res.text();
        assert.ok(!(res.status === 404 && /Cannot (GET|POST)/.test(body)), `${method.toUpperCase()} ${path} is missing`);
      }
    }
  });

  it('runs a whole delivery: take the job, scan, confirm, scan at the door, code, sign', async () => {
    const { orderId, labels } = await readyOrder();
    assert.ok((await d('GET', '/deliveries/available')).body.jobs.some((j: any) => j.id === orderId));
    assert.equal((await d('POST', `/deliveries/${orderId}/accept`)).status, 200);
    const detail = await d('GET', `/deliveries/${orderId}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.packages.length, 2);
    assert.equal(detail.body.pickup.name, 'Test Shop');
    assert.equal(detail.body.deliveryCode.required, false, 'no code until pickup');

    assert.equal((await d('POST', `/deliveries/${orderId}/pickup/arrive`)).status, 201);
    for (const l of labels) assert.equal((await d('POST', `/deliveries/${orderId}/pickup/scan`, { code: l.code })).body.scanType, 'PICKUP');
    assert.equal((await d('POST', `/deliveries/${orderId}/pickup/confirm`)).status, 200);
    assert.equal((await d('POST', `/deliveries/${orderId}/delivery/arrive`)).status, 201);
    for (const l of labels) assert.equal((await d('POST', `/deliveries/${orderId}/delivery/scan`, { code: l.code })).body.scanType, 'DELIVERY');

    const { code } = (await call('GET', '/orders/mine', customer)).body.find((o: any) => o.id === orderId).deliveryCode;
    assert.equal((await d('POST', `/deliveries/${orderId}/recipient/verify`, { code })).body.verified, true);
    assert.equal((await d('POST', `/deliveries/${orderId}/proof/photo`)).status, 410);
    const signature = `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(500)]).toString('base64')}`;
    const done = await d('POST', `/deliveries/${orderId}/complete`, { receivedByCustomer: true, signature, signaturePoints: 50, statementVersion: '2026-12-02', confirmed: true });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status, 'DELIVERED');
    assert.equal((await d('GET', '/earnings')).status, 200);
  });

  it('takes the app’s signature as pen strokes and keeps it as a plain SVG', async () => {
    const { orderId, labels } = await readyOrder();
    await d('POST', `/deliveries/${orderId}/accept`);
    for (const l of labels) await d('POST', `/deliveries/${orderId}/pickup/scan`, { code: l.code });
    await d('POST', `/deliveries/${orderId}/pickup/confirm`);
    for (const l of labels) await d('POST', `/deliveries/${orderId}/delivery/scan`, { code: l.code });
    const { code } = (await call('GET', '/orders/mine', customer)).body.find((o: any) => o.id === orderId).deliveryCode;
    await d('POST', `/deliveries/${orderId}/recipient/verify`, { code });
    const base = { receivedByCustomer: true, signaturePoints: 12, statementVersion: '2026-12-02', confirmed: true };
    assert.equal((await d('POST', `/deliveries/${orderId}/complete`, { ...base, signatureStrokes: { width: 300, height: 120, strokes: [[[1, 1]]] } })).status, 400, 'too few points');
    assert.equal((await d('POST', `/deliveries/${orderId}/complete`, { ...base, signatureStrokes: { width: 300, height: 120, strokes: [[['<script>', 1]]] } })).status, 400, 'numbers only');
    // A real hand never draws the same signature twice; neither does this.
    const strokes = [Array.from({ length: 12 }, (_, i) => [10 + i * 20, 60 + Math.sin(i) * 30 + Math.random() * 5])];
    const done = await d('POST', `/deliveries/${orderId}/complete`, { ...base, signatureStrokes: { width: 300, height: 120, strokes } });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const img = await fetch(`${server.baseUrl}/api/dispatch/orders/${orderId}/proof-of-delivery/signature`, { headers: { Authorization: `Bearer ${customer.token}` } });
    assert.equal(img.headers.get('content-type'), 'image/svg+xml');
    assert.match(img.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const svg = await img.text();
    assert.match(svg, /^<svg[^>]*><rect[^>]*\/><g[^>]*><path d="M[0-9. L-]+"\/><\/g><\/svg>$/);
  });

  it('lets a driver give a job back before collecting it', async () => {
    const { orderId } = await readyOrder();
    assert.equal((await d('POST', `/deliveries/${orderId}/decline`)).status, 204, 'not theirs yet');
    await d('POST', `/deliveries/${orderId}/accept`);
    assert.equal((await d('POST', `/deliveries/${orderId}/decline`)).status, 200);
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).driverId, null);
  });

  it('applies offline events once each, oldest first, and refuses what must be done online', async () => {
    const { orderId, labels } = await readyOrder();
    await d('POST', `/deliveries/${orderId}/accept`);
    const t = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
    const events = [
      { clientEventId: `evt-${randomUUID()}`, type: 'SCAN', occurredAt: t(3), payload: { code: labels[0].code } },
      { clientEventId: `evt-${randomUUID()}`, type: 'NOTE', occurredAt: t(2), orderId, payload: { note: 'Gate locked, waiting' } },
      { clientEventId: `evt-${randomUUID()}`, type: 'COMPLETE', occurredAt: t(1), orderId, payload: {} },
      { clientEventId: `evt-${randomUUID()}`, type: 'LOCATION', occurredAt: t(30), payload: { latitude: 18.01, longitude: -76.79 } },
      { clientEventId: `evt-${randomUUID()}`, type: 'SCAN', occurredAt: new Date(Date.now() + 3600_000).toISOString(), payload: { code: labels[1].code } },
    ];
    const res = await d('POST', '/deliveries/sync', { events });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(
      res.body.results.map((r: any) => r.status),
      ['APPLIED', 'APPLIED', 'REJECTED', 'APPLIED', 'REJECTED'],
    );
    assert.match(res.body.results[2].error, /online/);
    assert.match(res.body.results[4].error, /future/);
    const pkg = await prisma.orderPackage.findFirstOrThrow({ where: { orderId, sequence: 1 } });
    assert.equal(pkg.status, 'PICKUP_SCAN_VERIFIED');

    const again = await d('POST', '/deliveries/sync', { events });
    assert.ok(again.body.results.every((r: any) => r.status === 'DUPLICATE'), 'each counted once');
    assert.equal(await prisma.orderTrackingEvent.count({ where: { orderId, note: 'Gate locked, waiting' } }), 1);
    assert.equal((await d('POST', '/deliveries/sync', { events: [events[0], events[0]] })).status, 400);
  });

  it('takes a location only while the driver is working', async () => {
    const idle = await createDriver({ isOnline: false });
    const res = await call('POST', '/driver/location', idle, { latitude: 18, longitude: -76.8 });
    assert.equal(res.status, 409);
    await prisma.driverProfile.update({ where: { userId: idle.id }, data: { isOnline: true } });
    assert.equal((await call('POST', '/driver/location', idle, { latitude: 18, longitude: -76.8 })).status, 204);
  });

  it('gives an offline driver no jobs: an empty board and nothing to accept', async () => {
    const offline = await createDriver({ isOnline: false });
    const board = await call('GET', '/driver/deliveries/available', offline);
    assert.equal(board.status, 200);
    assert.deepEqual(board.body.jobs, []);
    assert.equal(board.body.offline, true);
    const accept = await call('POST', `/driver/deliveries/${randomUUID()}/accept`, offline);
    assert.equal(accept.status, 409);
    assert.match(accept.body.error, /offline/i);
    await prisma.driverProfile.update({ where: { userId: offline.id }, data: { isOnline: true } });
    assert.equal((await call('GET', '/driver/deliveries/available', offline)).body.offline, undefined);
  });

  it('keeps a suspended driver off jobs', async () => {
    const suspended = await createDriver();
    await acceptDriver(suspended, { shopId });
    await prisma.driverProfile.update({ where: { userId: suspended.id }, data: { suspendedAt: new Date(), suspendedReason: 'Test' } });
    assert.equal((await call('GET', '/driver/deliveries/available', suspended)).status, 403);
  });
});
