import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { api, createShop, createUser, createWarehouse, ensurePlatformAccount, createLedgerAccount, payOrders, prisma, startServer, type TestServer, type TestUser } from './helpers.js';
import { splitIsleDashFee } from '../src/lib/isleDashPricing.js';
import { unitWeight } from '../src/lib/productShipping.js';
import { env } from '../src/env.js';

const KINGSTON = { latitude: 18.0123, longitude: -76.7965 };

describe('Product shipping details (math)', () => {
  const on = { volumetricEnabled: true, volumetricDivisor: new Decimal(139) };
  const off = { ...on, volumetricEnabled: false };

  it('adds packaging to the product weight', () => {
    const w = unitWeight({ weightLb: 4, packagingWeightLb: 0.5 }, on);
    assert.equal(w.actualLb.toString(), '4.5');
    assert.equal(w.volumetricLb, null, 'no dimensions, no volumetric weight');
    assert.equal(w.chargeableLb.toString(), '4.5');
  });

  it('charges a bulky, light package by its size only when volumetric pricing is on', () => {
    // 20 × 20 × 20 in = 8000 in³ ÷ 139 = 57.55 lb
    const box = { weightLb: 3, packagingWeightLb: 1, packageLengthIn: 20, packageWidthIn: 20, packageHeightIn: 20 };
    assert.equal(unitWeight(box, on).volumetricLb!.toString(), '57.55');
    assert.equal(unitWeight(box, on).chargeableLb.toString(), '57.55');
    assert.equal(unitWeight(box, off).chargeableLb.toString(), '4');
    // A dense package keeps its actual weight.
    assert.equal(unitWeight({ ...box, weightLb: 80 }, on).chargeableLb.toString(), '81');
  });

  it('splits an IsleDash fee so the parts always add up', () => {
    const s = splitIsleDashFee({ driverSharePercent: 80 }, new Decimal(1500));
    assert.equal(s.driverJmd.toString(), '1200');
    assert.equal(s.platformJmd.toString(), '300');
    const odd = splitIsleDashFee({ driverSharePercent: 80 }, new Decimal(333.33));
    assert.equal(odd.driverJmd.plus(odd.platformJmd).toString(), '333.33');
    assert.equal(splitIsleDashFee({ driverSharePercent: 100 }, new Decimal(500)).platformJmd.toString(), '0');
  });
});

describe('Product shipping details (API)', () => {
  let server: TestServer;
  let customer: TestUser, admin: TestUser;
  const RESET = { baseFeeJmd: 300, includedKm: 0, perKmJmd: 0, includedWeightLb: 0, perPoundJmd: 0, maxWeightLb: null, volumetricEnabled: false, volumetricDivisor: 139, driverSharePercent: 100 };

  before(async () => {
    server = await startServer();
    [customer, admin] = await Promise.all([createUser('CUSTOMER'), createUser('ADMIN')]);
    await ensurePlatformAccount();
    Object.assign(env, { WIPAY_API_KEY: 'test-wipay-key', ENABLE_WIPAY_WEBHOOKS: true });
  });
  after(async () => {
    Object.assign(env, { WIPAY_API_KEY: '', ENABLE_WIPAY_WEBHOOKS: false });
    await call('PUT', '/admin/settings/isledash', admin, RESET);
    await server.close();
  });

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });
  const product = (shopId: string, extra: object = {}) => ({ shopId, title: 'Lamp', category: 'Home', priceJmd: 2000, stockQuantity: 5, images: ['https://example.com/a.jpg'], ...extra });

  it('validates and saves the new admin settings', async () => {
    assert.equal((await call('PUT', '/admin/settings/isledash', admin, { driverSharePercent: 101 })).status, 400);
    assert.equal((await call('PUT', '/admin/settings/isledash', admin, { volumetricDivisor: 0 })).status, 400);
    assert.equal((await call('PUT', '/admin/settings/isledash', admin, { includedMiles: 3 })).status, 400, 'miles are gone');
    const res = await call('PUT', '/admin/settings/isledash', admin, { includedKm: 5, perKmJmd: 60, driverSharePercent: 80, volumetricEnabled: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.includedKm, 5);
    assert.equal(res.body.perKmJmd, '60.00');
    assert.equal(res.body.driverSharePercent, 80);
    // Older apps still get miles.
    const rate = await call('GET', '/orders/isledash-rate');
    assert.equal(rate.body.perMileJmd, (60 * 1.609344).toFixed(2));
    assert.equal(rate.body.includedMiles, Number((5 / 1.609344).toFixed(2)));
    await call('PUT', '/admin/settings/isledash', admin, RESET);
  });

  it('saves a shop product’s package details and rejects bad ones', async () => {
    const owner = await createUser('STORE');
    const shopId = await createShop(owner.id);
    assert.equal((await call('POST', '/shop/products', owner, product(shopId, { packagingWeightLb: -1 }))).status, 400);
    assert.equal((await call('POST', '/shop/products', owner, product(shopId, { packageLengthIn: 0 }))).status, 400);
    assert.equal((await call('POST', '/shop/products', owner, product(shopId, { packageType: 'BARREL' }))).status, 400);

    const created = await call('POST', '/shop/products', owner, product(shopId, {
      weightLb: 3, packagingWeightLb: 0.5, packageLengthIn: 12, packageWidthIn: 10, packageHeightIn: 8, packageType: 'MEDIUM_BOX', isFragile: true,
    }));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.packageType, 'MEDIUM_BOX');
    assert.equal(created.body.isFragile, true);
    assert.equal(Number(created.body.packageHeightIn), 8);
    const edited = await call('PATCH', `/shop/products/${created.body.id}`, owner, { packageType: null, needsRefrigeration: true });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.packageType, null);
    assert.equal(edited.body.needsRefrigeration, true);
  });

  it('saves a warehouse product’s package details', async () => {
    const owner = await createUser('WAREHOUSE');
    const warehouseId = await createWarehouse(owner.id);
    const created = await call('POST', '/warehouse/products', owner, {
      warehouseId, title: 'Chair', category: 'Furniture', wholesalePriceJmd: 5000, stockQuantity: 2, images: ['https://example.com/a.jpg'],
      weightLb: 15, packagingWeightLb: 3, packageLengthIn: 30, packageWidthIn: 24, packageHeightIn: 20, packageType: 'LARGE_BOX',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(Number(created.body.packagingWeightLb), 3);
  });

  it('prices checkout by chargeable weight and splits the fee between driver and IsleVendor', async () => {
    await call('PUT', '/admin/settings/isledash', admin, { includedWeightLb: 10, perPoundJmd: 10, volumetricEnabled: true, driverSharePercent: 80 });
    const owner = await createUser('STORE');
    await createLedgerAccount(owner.id, 'STORE');
    const shopId = await createShop(owner.id);
    await call('PUT', `/shop/${shopId}/delivery-options`, owner, { offersIsleDash: true, offersSellerDelivery: false, offersPickup: false });
    // 4 lb actual, 20 in cube = 57.55 lb volumetric → 47.55 lb over → J$476 + J$300 base = J$776.
    const p = await prisma.shopProduct.create({
      data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Lampshade', category: 'Home', priceJmd: 1000, stockQuantity: 5, weightLb: 3, packagingWeightLb: 1, packageLengthIn: 20, packageWidthIn: 20, packageHeightIn: 20 },
    });
    const res = await call('POST', '/orders/checkout', customer, {
      items: [{ kind: 'STORE', storeId: shopId, masterProductId: p.id, quantity: 1 }],
      deliveryMethods: { [`shop:${shopId}`]: 'ISLEDASH' },
      deliveryAddress: '1 Main Street',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = res.body.orders[0];
    assert.equal(Number(order.deliveryWeightLb), 57.55);
    assert.equal(Number(order.driverFeeJmd), 620.8, '80% of 776');
    assert.equal(Number(order.isleDashCommissionJmd), 155.2);

    await payOrders(server, [order.id]);
    const platform = await prisma.ledgerTransaction.findFirstOrThrow({ where: { orderId: order.id, recipientAccount: { accountType: 'PLATFORM' } } });
    assert.equal(
      Number(platform.amountJmd),
      new Decimal(order.driverFeeJmd).plus(order.platformCommissionJmd).plus(order.isleDashCommissionJmd).toNumber(),
      'the whole IsleDash fee is held on the platform until delivery',
    );
    await call('PUT', '/admin/settings/isledash', admin, RESET);
  });

  it('previews shipping for the owner only, with warnings', async () => {
    await call('PUT', '/admin/settings/isledash', admin, { includedKm: 5, perKmJmd: 60, driverSharePercent: 80, volumetricEnabled: true });
    const owner = await createUser('STORE');
    const shopId = await createShop(owner.id);
    await call('PUT', `/shop/${shopId}/location`, owner, KINGSTON);
    const body = { from: { kind: 'shop', id: shopId }, destinationParish: 'St. Catherine', quantity: 1, weightLb: 2, packagingWeightLb: 0.5, packageLengthIn: 10, packageWidthIn: 8, packageHeightIn: 4, priceJmd: 100 };

    assert.equal((await call('POST', '/shipping/preview', await createUser('STORE'), body)).status, 403);
    assert.equal((await call('POST', '/shipping/preview', undefined, body)).status, 401);

    const res = await call('POST', '/shipping/preview', owner, body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.available, true);
    assert.equal(res.body.actualLb, '2.5');
    assert.equal(res.body.chargeableLb, '2.5');
    assert.ok(Number(res.body.distanceKm) > 5);
    assert.equal(new Decimal(res.body.driverJmd).plus(res.body.platformJmd).toFixed(2), res.body.feeJmd);
    assert.ok(res.body.warnings.some((w: string) => /more than the product/.test(w)));

    const bare = await call('POST', '/shipping/preview', owner, { from: { kind: 'shop', id: shopId }, destinationParish: 'Kingston' });
    assert.ok(bare.body.warnings.some((w: string) => /product weight/.test(w)));
    assert.ok(bare.body.warnings.some((w: string) => /length, width and height/.test(w)));
    await call('PUT', '/admin/settings/isledash', admin, RESET);
  });
});
