import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  api,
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
} from './helpers.js';
import { releaseEscrowForOrder } from '../src/modules/ledger/ledger.service.js';
import { env } from '../src/env.js';

describe('Shipping reports', () => {
  let server: TestServer;
  let customer: TestUser, admin: TestUser, owner: TestUser;
  let shopId: string;
  let freeOrderId: string, ownOrderId: string;
  const FLAT = { baseFeeJmd: 1500, fallbackFeeJmd: 1500, extraItemPercent: 50, driverSharePercent: 80 };
  const RESET = { baseFeeJmd: 300, fallbackFeeJmd: 300, extraItemPercent: 50, driverSharePercent: 100 };

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });
  const raw = (path: string, user: TestUser) => fetch(`${server.baseUrl}/api${path}`, { headers: { Authorization: `Bearer ${user.token}` } });

  before(async () => {
    server = await startServer();
    [customer, admin, owner] = await Promise.all([createUser('CUSTOMER'), createUser('ADMIN'), createUser('STORE')]);
    await ensurePlatformAccount();
    await createLedgerAccount(owner.id, 'STORE');
    Object.assign(env, { WIPAY_API_KEY: 'test-wipay-key', ENABLE_WIPAY_WEBHOOKS: true, ENABLE_ESCROW_RELEASE: true });
    await call('PUT', '/admin/settings/isledash', admin, FLAT);

    shopId = await createShop(owner.id);
    await call('PUT', `/shop/${shopId}/delivery-options`, owner, { offersIsleDash: true, offersSellerDelivery: true, sellerDeliveryFeeJmd: 400, offersPickup: false });
    const free = await prisma.shopProduct.create({ data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Fan', category: 'Home', priceJmd: 10_000, stockQuantity: 9, offersFreeShipping: true } });
    const plain = await prisma.shopProduct.create({ data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Kettle', category: 'Home', priceJmd: 2000, stockQuantity: 9 } });
    const line = (id: string) => [{ kind: 'STORE', storeId: shopId, masterProductId: id, quantity: 1 }];
    const checkout = (id: string, method: string) =>
      call('POST', '/orders/checkout', customer, { items: line(id), deliveryMethods: { [`shop:${shopId}`]: method }, deliveryAddress: '1 Main Street', deliveryParish: 'St. Andrew' });

    // Free IsleDash delivery, delivered and paid out to the driver.
    freeOrderId = (await checkout(free.id, 'ISLEDASH')).body.orders[0].id;
    // The shop's own delivery with a courier, J$400 paid by the customer.
    ownOrderId = (await checkout(plain.id, 'SELLER_DELIVERY')).body.orders[0].id;
    await payOrders(server, [freeOrderId, ownOrderId]);
    // Left unpaid: counted, not summed.
    await checkout(plain.id, 'ISLEDASH');

    const driver = await createUser('DRIVER');
    await prisma.driverProfile.create({ data: { userId: driver.id, isKycApproved: true, applicantStatus: 'APPROVED', vehicleType: 'SEDAN' } });
    await prisma.order.update({ where: { id: freeOrderId }, data: { driverId: driver.id, status: 'DELIVERED', deliveredAt: new Date() } });
    await prisma.$transaction((tx) => releaseEscrowForOrder(tx, freeOrderId));
  });

  after(async () => {
    Object.assign(env, { WIPAY_API_KEY: '', ENABLE_WIPAY_WEBHOOKS: false, ENABLE_ESCROW_RELEASE: false });
    await call('PUT', '/admin/settings/isledash', admin, RESET);
    await server.close();
  });

  it('lets a business record what an outside courier cost, even after delivery', async () => {
    assert.equal((await call('PUT', `/dispatch/orders/${ownOrderId}/courier`, owner, { courierName: 'Knutsford', courierCostJmd: -1 })).status, 400);
    await call('POST', `/dispatch/orders/${ownOrderId}/ready`, owner);
    await call('POST', `/dispatch/orders/${ownOrderId}/complete`, owner, {});
    const res = await call('PUT', `/dispatch/orders/${ownOrderId}/courier`, owner, { courierName: 'Knutsford', courierCostJmd: 250 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(Number(res.body.courierCostJmd), 250);
  });

  it('reports shipping money, counts and breakdowns for IsleVendor', async () => {
    assert.equal((await call('GET', `/admin/reports/shipping?shopId=${shopId}`, owner)).status, 403);
    assert.equal((await call('GET', '/admin/reports/shipping?from=2026-12-10&to=2026-12-01', admin)).status, 400);

    const res = await call('GET', `/admin/reports/shipping?shopId=${shopId}`, admin);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const { counts, money, rates, byParish, byVehicle, byVendor, reconciliation } = res.body;
    assert.equal(counts.orders, 3);
    assert.equal(counts.awaitingPayment, 1, 'counted, not summed');
    assert.equal(counts.delivered, 2);
    assert.equal(counts.freeShipping, 1);
    assert.equal(counts.externalCourier, 1);
    assert.deepEqual(money, {
      shippingRevenueJmd: '1900.00',
      isleDashRevenueJmd: '1500.00',
      customerPaidJmd: '400.00',
      vendorFundedJmd: '1500.00',
      platformFundedJmd: '0.00',
      driverEarningsJmd: '1200.00',
      driverEarnedJmd: '1200.00',
      outstandingDriverJmd: '0.00',
      platformCommissionJmd: '300.00',
      sellerDeliveryFeesJmd: '400.00',
      courierCostJmd: '250.00',
    });
    assert.equal(rates.completionPercent, 100);
    assert.equal(byParish[0].parish, 'St. Andrew');
    assert.equal(byVehicle[0].vehicleType, 'SEDAN');
    assert.equal(byVehicle[0].driverJmd, '1200.00');
    assert.equal(byVendor[0].vendorFundedJmd, '1500.00');
    assert.equal(byVendor[0].estimatedNetJmd, (10_000 + 2000 + 400 - 1500 - 250).toFixed(2));
    assert.equal(reconciliation.checked, 1);
    assert.equal(reconciliation.mismatchCount, 0, 'the driver was paid exactly their fee');
  });

  it('flags a delivered IsleDash order whose driver was never paid', async () => {
    const wOwner = await createUser('WAREHOUSE');
    const warehouseId = await createWarehouse(wOwner.id);
    const order = await createOrder({ customerId: customer.id, warehouseId, status: 'DELIVERED' });
    const res = await call('GET', `/admin/reports/shipping?warehouseId=${warehouseId}`, admin);
    assert.equal(res.body.reconciliation.mismatchCount, 1);
    assert.deepEqual(res.body.reconciliation.mismatches[0], { orderId: order.id, expectedJmd: '300.00', paidJmd: '0.00' });
  });

  it('exports the orders as CSV, audited, with formulas neutralised', async () => {
    const res = await raw(`/admin/reports/shipping?shopId=${shopId}&format=csv`, admin);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/csv/);
    const lines = (await res.text()).split('\r\n');
    assert.match(lines[0], /"order_id"/);
    assert.equal(lines.length, 3, 'header + the two paid orders');
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'shipping.report_exported' } }));

    // A courier name typed as a formula stays text.
    await call('PUT', `/dispatch/orders/${ownOrderId}/courier`, owner, { courierName: '=HYPERLINK("x")', courierCostJmd: 250 });
    const vendor = await (await raw(`/shipping/reports/shop/${shopId}?format=csv`, owner)).text();
    assert.ok(vendor.includes(`"'=HYPERLINK(""x"")"`), vendor);
    await call('PUT', `/dispatch/orders/${ownOrderId}/courier`, owner, { courierName: 'Knutsford', courierCostJmd: 250 });
  });

  it('gives a business its own shipping costs, by order and by product', async () => {
    assert.equal((await call('GET', `/shipping/reports/shop/${shopId}`, await createUser('STORE'))).status, 403);
    const res = await call('GET', `/shipping/reports/shop/${shopId}`, owner);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.totals, {
      orders: 2,
      shippingExpensesJmd: '1750.00',
      freeShippingJmd: '1500.00',
      freeShippingOrders: 1,
      isleDashDeductionsJmd: '1500.00',
      customerPaidJmd: '400.00',
      ownDeliveryIncomeJmd: '400.00',
      courierCostJmd: '250.00',
      externalCourierShipments: 1,
    });
    const fan = res.body.byProduct.find((p: any) => p.title === 'Fan');
    assert.equal(fan.youPaidJmd, '1500.00');
    assert.equal(fan.customerPaidJmd, '0.00');
    assert.equal(res.body.byOrder.length, 2);
  });

  it('keeps a warehouse’s report from its staff', async () => {
    const wOwner = await createUser('WAREHOUSE');
    const warehouseId = await createWarehouse(wOwner.id);
    const staff = await createUser('WAREHOUSE');
    await prisma.warehouseMember.create({ data: { warehouseId, userId: staff.id, role: 'STAFF' } });
    assert.equal((await call('GET', `/shipping/reports/warehouse/${warehouseId}`, staff)).status, 403);
    assert.equal((await call('GET', `/shipping/reports/warehouse/${warehouseId}`, wOwner)).status, 200);
  });
});
