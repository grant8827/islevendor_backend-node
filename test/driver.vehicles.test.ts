import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import {
  acceptDriver,
  api,
  createDriver,
  createLedgerAccount,
  createOrder,
  createShop,
  createUser,
  createWarehouse,
  ensurePlatformAccount,
  payOrders,
  prisma,
  startServer,
  type TestServer,
  type TestUser,
  prepareLabels,
} from './helpers.js';
import { DEFAULT_VEHICLE_LIMITS, effectiveLimits, fitProblem, type DriverVehicle } from '../src/lib/vehicleCapacity.js';
import { FREE_SHIPPING_POLICY_VERSION } from '../src/lib/freeShipping.js';
import { env } from '../src/env.js';

const d = (n: number) => new Decimal(n);
const vehicle = (v: Partial<DriverVehicle>): DriverVehicle => ({
  vehicleType: null,
  hasColdBox: false,
  vehicleMaxWeightLb: null,
  vehicleMaxLengthIn: null,
  vehicleMaxWidthIn: null,
  vehicleMaxHeightIn: null,
  ...v,
});

describe('Vehicle capacity (rules)', () => {
  it('takes the smaller of the driver’s figures and the vehicle type’s', () => {
    const own = effectiveLimits(vehicle({ vehicleType: 'SEDAN', vehicleMaxWeightLb: d(100), vehicleMaxLengthIn: d(500) }), DEFAULT_VEHICLE_LIMITS);
    assert.equal(own.maxWeightLb.toNumber(), 100, 'the driver says less');
    assert.equal(own.maxLengthIn.toNumber(), 40, 'but not more than a car');
    assert.equal(effectiveLimits(vehicle({}), DEFAULT_VEHICLE_LIMITS).maxWeightLb.toNumber(), 40, 'no vehicle on file: a motorcycle');
    assert.equal(effectiveLimits(vehicle({ vehicleType: 'CARGO_VAN', hasColdBox: true }), DEFAULT_VEHICLE_LIMITS).refrigerated, true);
  });

  it('checks weight, the longest side and refrigeration, and passes what isn’t recorded', () => {
    const moto = DEFAULT_VEHICLE_LIMITS.MOTORCYCLE;
    assert.equal(fitProblem(moto, { weightLb: null, longestSideIn: null, refrigerated: false }), null);
    assert.match(fitProblem(moto, { weightLb: d(41), longestSideIn: null, refrigerated: false })!, /up to 40 lb/);
    assert.match(fitProblem(moto, { weightLb: d(5), longestSideIn: d(30), refrigerated: false })!, /up to 20 in/);
    assert.match(fitProblem(moto, { weightLb: d(5), longestSideIn: d(10), refrigerated: true })!, /refrigeration/);
    assert.equal(fitProblem(DEFAULT_VEHICLE_LIMITS.REFRIGERATED_VAN, { weightLb: d(500), longestSideIn: d(60), refrigerated: true }), null);
  });
});

describe('Drivers, vehicles, failed deliveries and Express (API)', () => {
  let server: TestServer;
  let customer: TestUser, admin: TestUser, warehouseOwner: TestUser;
  let warehouseId: string;
  const KINGSTON = { lng: -76.79, lat: 18.01 };
  const RESET = { baseFeeJmd: 300, fallbackFeeJmd: 300, extraItemPercent: 50, driverSharePercent: 100, expressEnabled: false, expressSurchargeJmd: 0 };

  before(async () => {
    server = await startServer();
    [customer, admin, warehouseOwner] = await Promise.all([createUser('CUSTOMER'), createUser('ADMIN'), createUser('WAREHOUSE')]);
    warehouseId = await createWarehouse(warehouseOwner.id);
    await ensurePlatformAccount();
    Object.assign(env, { WIPAY_API_KEY: 'test-wipay-key', ENABLE_WIPAY_WEBHOOKS: true });
  });
  after(async () => {
    Object.assign(env, { WIPAY_API_KEY: '', ENABLE_WIPAY_WEBHOOKS: false });
    await call('PUT', '/admin/settings/isledash', admin, RESET);
    await prisma.isleDashVehicleLimit.deleteMany();
    // Nobody stays online for other test files' dispatch queries.
    await prisma.driverProfile.updateMany({ data: { isOnline: false } });
    await server.close();
  });

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });

  /** An approved, online driver with this vehicle, accepted by the business, optionally located at the business (so live offers reach them). */
  async function driverWith(vehicleType: string | null, business: { warehouseId: string } | { shopId: string } = { warehouseId }, online = false) {
    const driver = await createDriver();
    await prisma.driverProfile.update({ where: { userId: driver.id }, data: { vehicleType: vehicleType as never } });
    if (online) {
      await prisma.$executeRaw`UPDATE driver_profiles SET current_location = ST_SetSRID(ST_MakePoint(${KINGSTON.lng}, ${KINGSTON.lat}), 4326) WHERE user_id = ${driver.id}::uuid`;
    }
    await acceptDriver(driver, business);
    return driver;
  }
  const readyOrder = (data: object = {}) =>
    createOrder({ customerId: customer.id, warehouseId, status: 'READY_FOR_PICKUP' }).then((o) => prisma.order.update({ where: { id: o.id }, data }));

  it('lets a driver describe their vehicle, never above its type’s limits', async () => {
    const driver = await createDriver();
    const body = { vehicleType: 'SEDAN', hasColdBox: false, vehicleMaxWeightLb: 120, vehicleMaxLengthIn: 90, vehicleMaxWidthIn: null, vehicleMaxHeightIn: null };
    assert.equal((await call('PUT', '/drivers/me/vehicle', driver, { ...body, vehicleType: 'SPACESHIP' })).status, 400);
    assert.equal((await call('PUT', '/drivers/me/vehicle', customer, body)).status, 403);
    const res = await call('PUT', '/drivers/me/vehicle', driver, body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.limits.maxWeightLb, 120);
    assert.equal(res.body.limits.maxLengthIn, 40, 'a car’s 40 in, not the 90 typed');
    assert.equal(res.body.vehicleTypes.length, 8);
    assert.deepEqual(res.body.vehicleTypes.filter((t: any) => t.signUp).map((t: any) => t.label), ['Motorbike', 'Sedan', 'Wagon', 'SUV', 'Van', 'Truck']);
  });

  it('lets only an admin change vehicle limits, and audits it', async () => {
    const rows = [{ vehicleType: 'MOTORCYCLE', maxWeightLb: 50, maxLengthIn: 24, maxWidthIn: 18, maxHeightIn: 18, refrigerated: false }];
    assert.equal((await call('PUT', '/admin/settings/isledash/vehicles', warehouseOwner, rows)).status, 403);
    assert.equal((await call('PUT', '/admin/settings/isledash/vehicles', admin, [...rows, rows[0]])).status, 400);
    const res = await call('PUT', '/admin/settings/isledash/vehicles', admin, rows);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.find((r: any) => r.vehicleType === 'MOTORCYCLE').maxWeightLb, 50);
    assert.equal(res.body.find((r: any) => r.vehicleType === 'SEDAN').maxWeightLb, 150, 'others keep the defaults');
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'settings.vehicle_limits_changed' } }));
    await prisma.isleDashVehicleLimit.deleteMany();
  });

  it('shows the job board with what each driver can take, and lets them accept once', async () => {
    const moto = await driverWith('MOTORCYCLE');
    const van = await driverWith('CARGO_VAN');
    const light = await readyOrder({ deliveryWeightLb: 5, packageLongestSideIn: 10 });
    const heavy = await readyOrder({ deliveryWeightLb: 100, isExpress: true });

    const board = await call('GET', '/dispatch/jobs', moto);
    assert.equal(board.status, 200, JSON.stringify(board.body));
    const job = (id: string) => board.body.jobs.find((j: any) => j.id === id);
    assert.equal(job(light.id).canTake, true);
    assert.equal(job(heavy.id).canTake, false);
    assert.match(job(heavy.id).cantTakeReason, /up to 40 lb/);
    assert.ok(board.body.jobs.findIndex((j: any) => j.id === heavy.id) < board.body.jobs.findIndex((j: any) => j.id === light.id), 'express first');
    assert.equal((await call('GET', '/dispatch/jobs', await driverWith('SEDAN', { shopId: await createShop((await createUser('STORE')).id) }))).body.jobs.some((j: any) => j.id === light.id), false, 'only jobs from businesses that accepted them');

    assert.equal((await call('POST', `/dispatch/orders/${heavy.id}/accept`, moto)).status, 409);
    const taken = await call('POST', `/dispatch/orders/${heavy.id}/accept`, van);
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: heavy.id } })).driverId, van.id);
    assert.equal((await call('POST', `/dispatch/orders/${heavy.id}/accept`, await driverWith('BOX_TRUCK'))).status, 409, 'already taken');
    assert.equal((await call('POST', `/dispatch/orders/${light.id}/accept`, await createDriver())).status, 403, 'not accepted by this business');
  });

  it('offers a ready job only to online drivers whose vehicle can carry it', async () => {
    const owner = await createUser('WAREHOUSE');
    const wid = await createWarehouse(owner.id);
    const moto = await driverWith('MOTORCYCLE', { warehouseId: wid }, true);
    const van = await driverWith('CARGO_VAN', { warehouseId: wid }, true);
    const order = await createOrder({ customerId: customer.id, warehouseId: wid, status: 'PACKING' });
    await prisma.order.update({ where: { id: order.id }, data: { deliveryWeightLb: 100 } });
    await prepareLabels(server, owner.token, order.id);
    const res = await call('POST', `/dispatch/orders/${order.id}/ready`, owner);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.dispatched, true);
    assert.deepEqual(res.body.offeredTo, [van.id]);
    assert.ok(!res.body.offeredTo.includes(moto.id));
  });

  it('refuses a label scan by a driver whose vehicle can’t carry it', async () => {
    const moto = await driverWith('MOTORCYCLE');
    const order = await readyOrder({ needsRefrigeration: true });
    const { token } = (await call('POST', `/dispatch/orders/${order.id}/pickup-token`, warehouseOwner)).body;
    const res = await call('POST', `/dispatch/orders/${order.id}/scan-pickup`, moto, { token });
    assert.equal(res.status, 409);
    assert.match(res.body.error ?? res.body.message, /refrigeration/);
  });

  it('lets an admin see candidates and assign a driver who fits', async () => {
    const moto = await driverWith('MOTORCYCLE');
    const truck = await driverWith('BOX_TRUCK');
    const order = await readyOrder({ deliveryWeightLb: 300 });
    const list = await call('GET', `/dispatch/orders/${order.id}/candidates`, admin);
    assert.equal(list.status, 200);
    assert.equal(list.body.candidates.find((c: any) => c.driverId === truck.id).canTake, true);
    assert.equal(list.body.candidates.find((c: any) => c.driverId === moto.id).canTake, false);
    assert.equal((await call('GET', `/dispatch/orders/${order.id}/candidates`, warehouseOwner)).status, 403);

    assert.equal((await call('POST', `/dispatch/orders/${order.id}/assign`, admin, { driverId: moto.id })).status, 409);
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/assign`, admin, { driverId: customer.id })).status, 400);
    const res = await call('POST', `/dispatch/orders/${order.id}/assign`, admin, { driverId: truck.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.driverId, truck.id);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'dispatch.driver_assigned', targetId: order.id } }));
  });

  it('records driver progress, a failed delivery and the return, without moving money', async () => {
    const driver = await driverWith('SEDAN');
    const order = await readyOrder();
    await call('POST', `/dispatch/orders/${order.id}/accept`, driver);
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/progress`, driver, { stage: 'OUT_FOR_DELIVERY' })).status, 409, 'not picked up yet');
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/progress`, driver, { stage: 'EN_ROUTE_TO_PICKUP' })).status, 201);
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/progress`, await driverWith('SEDAN'), { stage: 'EN_ROUTE_TO_PICKUP' })).status, 403);

    await prisma.order.update({ where: { id: order.id }, data: { status: 'PICKED_UP' } });
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/failed`, driver, { reason: 'OTHER' })).status, 400, 'say what went wrong');
    const failed = await call('POST', `/dispatch/orders/${order.id}/failed`, driver, { reason: 'CUSTOMER_UNAVAILABLE', note: 'No answer' });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.status, 'DELIVERY_FAILED');
    assert.equal((await call('POST', `/dispatch/orders/${order.id}/failed`, driver, { reason: 'REFUSED' })).status, 409, 'once');

    const mine = await call('GET', '/drivers/me/deliveries', driver);
    assert.equal(mine.body.inProgress.find((o: any) => o.id === order.id).deliveryFailureReason, 'CUSTOMER_UNAVAILABLE', 'still theirs to bring back');

    assert.equal((await call('POST', `/dispatch/orders/${order.id}/returned`, driver, {})).status, 403);
    const back = await call('POST', `/dispatch/orders/${order.id}/returned`, warehouseOwner, {});
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.status, 'RETURNED');
    const events = await prisma.orderTrackingEvent.findMany({ where: { orderId: order.id }, orderBy: { createdAt: 'asc' } });
    assert.deepEqual(events.slice(-2).map((e) => e.status), ['DELIVERY_FAILED', 'RETURNED']);
    assert.equal(await prisma.ledgerTransaction.count({ where: { orderId: order.id } }), 0, 'no money moved');
  });

  it('lets a business on its own delivery add a courier, report a failure and restock the return', async () => {
    const owner = await createUser('STORE');
    await createLedgerAccount(owner.id, 'STORE');
    const shopId = await createShop(owner.id);
    await call('PUT', `/shop/${shopId}/delivery-options`, owner, { offersIsleDash: false, offersSellerDelivery: true, sellerDeliveryFeeJmd: 400, offersPickup: false });
    const p = await prisma.shopProduct.create({ data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Kettle', category: 'Home', priceJmd: 3000, stockQuantity: 5 } });
    const placed = await call('POST', '/orders/checkout', customer, {
      items: [{ kind: 'STORE', storeId: shopId, masterProductId: p.id, quantity: 2 }],
      deliveryMethods: { [`shop:${shopId}`]: 'SELLER_DELIVERY' },
      deliveryAddress: '1 Main Street',
    });
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const id = placed.body.orders[0].id;
    await payOrders(server, [id]);
    assert.equal((await prisma.shopProduct.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity, 3);

    assert.equal((await call('PUT', `/dispatch/orders/${id}/courier`, owner, { courierName: 'Knutsford Express', trackingUrl: 'javascript:alert(1)' })).status, 400);
    const courier = await call('PUT', `/dispatch/orders/${id}/courier`, owner, { courierName: 'Knutsford Express', trackingNumber: 'KE123', trackingUrl: 'https://example.com/t/KE123' });
    assert.equal(courier.status, 200, JSON.stringify(courier.body));
    assert.equal((await call('POST', `/dispatch/orders/${id}/failed`, owner, { reason: 'WRONG_ADDRESS' })).status, 409, 'not sent out yet');
    await call('POST', `/dispatch/orders/${id}/ready`, owner);
    assert.equal((await call('POST', `/dispatch/orders/${id}/failed`, owner, { reason: 'WRONG_ADDRESS' })).status, 200);

    const live = await call('GET', `/orders/${id}/live`, customer);
    assert.equal(live.status, 200);
    assert.deepEqual(live.body.courier, { name: 'Knutsford Express', trackingNumber: 'KE123', trackingUrl: 'https://example.com/t/KE123' });
    assert.equal(live.body.failure.reason, 'WRONG_ADDRESS');

    assert.equal((await call('POST', `/dispatch/orders/${id}/returned`, owner, { restock: true })).status, 200);
    assert.equal((await prisma.shopProduct.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity, 5, 'back in stock');
  });

  it('shares the driver’s position and an ETA only while the order is out for delivery', async () => {
    const driver = await driverWith('SEDAN', { warehouseId }, true);
    const order = await readyOrder({ driverId: driver.id, deliveryLatitude: 18.05, deliveryLongitude: -76.78 });
    assert.equal((await call('GET', `/orders/${order.id}/live`, customer)).body.live, null, 'not picked up yet');
    await prisma.order.update({ where: { id: order.id }, data: { status: 'PICKED_UP' } });
    const live = await call('GET', `/orders/${order.id}/live`, customer);
    assert.equal(live.status, 200, JSON.stringify(live.body));
    assert.equal(live.body.live.driverLocation.latitude, KINGSTON.lat);
    assert.ok(Number(live.body.live.distanceKm) > 4);
    assert.ok(live.body.live.etaMinutes >= 1);
    assert.equal((await call('GET', `/orders/${order.id}/live`, await createUser('CUSTOMER'))).status, 404, 'a stranger can’t tell it exists');
  });

  it('offers IsleDash Express only when on and a fitting driver is nearby, and charges the customer for it', async () => {
    await call('PUT', '/admin/settings/isledash', admin, { baseFeeJmd: 1000, fallbackFeeJmd: 1000, driverSharePercent: 80, expressEnabled: true, expressSurchargeJmd: 500 });
    const owner = await createUser('STORE');
    await createLedgerAccount(owner.id, 'STORE');
    const shopId = await createShop(owner.id);
    await call('PUT', `/shop/${shopId}/delivery-options`, owner, { offersIsleDash: true, offersSellerDelivery: false, offersPickup: false });
    const p = await prisma.shopProduct.create({
      data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Fan', category: 'Home', priceJmd: 8000, stockQuantity: 5, offersFreeShipping: true, freeShippingPolicyVersion: FREE_SHIPPING_POLICY_VERSION },
    });
    const items = [{ kind: 'STORE', storeId: shopId, masterProductId: p.id, quantity: 1 }];
    const key = `shop:${shopId}`;
    const quote = async () => (await call('POST', '/orders/quote', undefined, { items })).body.sellers[0].options;

    assert.ok(!(await quote()).some((o: any) => o.method === 'ISLEDASH_EXPRESS'), 'no driver nearby');
    const refused = await call('POST', '/orders/checkout', customer, { items, deliveryMethods: { [key]: 'ISLEDASH_EXPRESS' }, deliveryAddress: '1 Main Street' });
    assert.equal(refused.status, 409);

    await driverWith('SEDAN', { shopId }, true);
    const options = await quote();
    const express = options.find((o: any) => o.method === 'ISLEDASH_EXPRESS');
    assert.ok(express, JSON.stringify(options));
    // Free shipping covers the standard J$1,000; the customer pays the J$500 upgrade.
    assert.equal(express.fullFeeJmd, '1500.00');
    assert.equal(express.feeJmd, '500.00');
    assert.equal(express.freeShipping.sellerPaysJmd, '1000.00');

    const res = await call('POST', '/orders/checkout', customer, { items, deliveryMethods: { [key]: 'ISLEDASH_EXPRESS' }, deliveryAddress: '1 Main Street' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = res.body.orders[0];
    assert.equal(order.isExpress, true);
    assert.equal(order.deliveryMethod, 'ISLEDASH');
    assert.equal(Number(order.driverFeeJmd), 1200, '80% of the full J$1,500');
    assert.equal(Number(order.vendorShippingJmd), 1000);
    assert.equal(Number(order.totalPaidJmd), 8000 + Number(order.platformCommissionJmd) + 500);
    assert.equal(order.isleDashQuote.expressJmd, '500.00');

    await call('PUT', '/admin/settings/isledash', admin, { expressEnabled: false });
    assert.ok(!(await quote()).some((o: any) => o.method === 'ISLEDASH_EXPRESS'), 'switched off');
  });
});
