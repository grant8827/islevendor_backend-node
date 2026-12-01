import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { api, createShop, createUser, prisma, startServer, type TestServer, type TestUser } from './helpers.js';
import { NO_ZONES, isleDashQuote, zoneRateKey, type IsleDashPricing, type PackageTraits } from '../src/lib/isleDashPricing.js';
import { perItemFees, shippingTotal } from '../src/lib/deliveryOptions.js';
import { canonicalParish, nearestParish } from '../src/lib/parishes.js';

const pricing: IsleDashPricing = {
  baseFeeJmd: new Decimal(500),
  includedKm: new Decimal(5),
  perKmJmd: new Decimal(60),
  minFeeJmd: new Decimal(0),
  maxFeeJmd: null,
  maxKm: new Decimal(50),
  extraItemPercent: 50,
  fallbackFeeJmd: new Decimal(600),
  roadAdjustPercent: 30,
  includedWeightLb: new Decimal(10),
  perPoundJmd: new Decimal(0),
  maxWeightLb: null,
  volumetricEnabled: false,
  volumetricDivisor: new Decimal(139),
  driverSharePercent: 80,
  fragileSurchargeJmd: new Decimal(300),
  refrigerationSurchargeJmd: new Decimal(400),
  oversizedSurchargeJmd: new Decimal(700),
  oversizedSideIn: new Decimal(48),
  heavySurchargeJmd: new Decimal(500),
  heavyPackageLb: new Decimal(50),
  ruralSurchargeJmd: new Decimal(500),
  fuelSurchargePercent: new Decimal(10),
  expressEnabled: false,
  expressSurchargeJmd: new Decimal(0),
  zones: {
    rural: new Set(['Portland']),
    unserved: new Set(['St. Thomas']),
    rates: new Map([[zoneRateKey('Kingston', 'St. James'), new Decimal(3000)]]),
  },
};

const KINGSTON = { latitude: 18.0123, longitude: -76.7965 };
const MONTEGO_BAY = { latitude: 18.4762, longitude: -77.8939 };
const plain: PackageTraits = { fragile: false, refrigerated: false, longestSideIn: null, heaviestPackageLb: new Decimal(1) };

describe('IsleDash surcharges and parish zones (math)', () => {
  it('reads parish names however they were written, and finds the nearest parish', () => {
    assert.equal(canonicalParish('St Andrew'), 'St. Andrew');
    assert.equal(canonicalParish('saint  catherine'), 'St. Catherine');
    assert.equal(canonicalParish('Atlantis'), null);
    assert.equal(nearestParish(MONTEGO_BAY), 'St. James');
  });

  it('adds each surcharge once per delivery, then fuel on top', () => {
    const traits: PackageTraits = { fragile: true, refrigerated: true, longestSideIn: new Decimal(60), heaviestPackageLb: new Decimal(55) };
    const q = isleDashQuote(pricing, null, null, new Decimal(5), { fromParish: 'Kingston', toParish: 'Portland' }, traits);
    assert.ok(q.available);
    assert.equal(q.breakdown.basis, 'fallback');
    // 600 + fragile 300 + refrigerated 400 + oversized 700 + heavy 500 + rural 500 = 3000; fuel 10% = 300.
    assert.deepEqual(q.breakdown.charges.map((c) => [c.key, c.amountJmd.toNumber()]), [
      ['fragile', 300], ['refrigerated', 400], ['oversized', 700], ['heavy', 500], ['rural', 500], ['fuel', 300],
    ]);
    // Surcharges go on the first item only; a second item costs 50% of the 600 base.
    assert.equal(perItemFees(q.rate, 1)[0].toNumber(), 3300);
    assert.equal(shippingTotal(q.rate, 2).toNumber(), 3600);
  });

  it('leaves out surcharges that do not apply or are switched off', () => {
    const q = isleDashQuote({ ...pricing, oversizedSideIn: null, fuelSurchargePercent: new Decimal(0) }, null, null, new Decimal(1), { fromParish: 'Kingston', toParish: 'Kingston' }, {
      ...plain,
      longestSideIn: new Decimal(100),
    });
    assert.ok(q.available);
    assert.deepEqual(q.breakdown.charges, []);
    assert.equal(shippingTotal(q.rate, 1).toNumber(), 600);
  });

  it('uses a parish rate instead of distance, past the distance limit, either way round', () => {
    const there = isleDashQuote(pricing, KINGSTON, MONTEGO_BAY, new Decimal(1), { fromParish: 'Kingston', toParish: 'St. James' }, plain);
    assert.ok(there.available, 'over 50 km, but the parish rate applies');
    assert.equal(there.breakdown.basis, 'parish_rate');
    assert.equal(there.breakdown.baseJmd.toNumber(), 3000);
    const back = isleDashQuote(pricing, MONTEGO_BAY, KINGSTON, new Decimal(1), { fromParish: 'St. James', toParish: 'Kingston' }, plain);
    assert.ok(back.available && back.breakdown.baseJmd.toNumber() === 3000);
    // Without a parish rate the distance limit still applies.
    assert.equal(isleDashQuote(pricing, KINGSTON, MONTEGO_BAY, new Decimal(1), { fromParish: 'Kingston', toParish: 'Hanover' }, plain).available, false);
  });

  it("doesn't offer IsleDash to a parish it doesn't serve", () => {
    const q = isleDashQuote(pricing, null, null, new Decimal(1), { fromParish: 'Kingston', toParish: 'St. Thomas' }, plain);
    assert.equal(q.available, false);
    assert.match(!q.available ? q.reason : '', /doesn't deliver to St\. Thomas/);
    assert.ok(isleDashQuote({ ...pricing, zones: NO_ZONES }, null, null, new Decimal(1), { fromParish: 'Kingston', toParish: 'St. Thomas' }, plain).available);
  });
});

describe('IsleDash surcharges and parish zones (API)', () => {
  let server: TestServer;
  let customer: TestUser, admin: TestUser;
  const SURCHARGES_OFF = { fragileSurchargeJmd: 0, refrigerationSurchargeJmd: 0, oversizedSurchargeJmd: 0, oversizedSideIn: null, heavySurchargeJmd: 0, heavyPackageLb: null, ruralSurchargeJmd: 0, fuelSurchargePercent: 0 };
  const NO_ZONES_BODY = { parishes: [], rates: [] };

  before(async () => {
    server = await startServer();
    [customer, admin] = await Promise.all([createUser('CUSTOMER'), createUser('ADMIN')]);
  });
  after(async () => {
    await call('PUT', '/admin/settings/isledash', admin, { ...SURCHARGES_OFF, baseFeeJmd: 300, fallbackFeeJmd: 300 });
    await call('PUT', '/admin/settings/isledash/zones', admin, NO_ZONES_BODY);
    await server.close();
  });

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });

  async function kingstonShop(product: object = {}) {
    const owner = await createUser('STORE');
    const shopId = await createShop(owner.id);
    await prisma.shop.update({ where: { id: shopId }, data: { parish: 'Kingston' } });
    await call('PUT', `/shop/${shopId}/delivery-options`, owner, { offersIsleDash: true, offersSellerDelivery: false, offersPickup: true });
    const p = await prisma.shopProduct.create({
      data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Vase', category: 'Home', priceJmd: 1000, stockQuantity: 10, ...product },
    });
    return { key: `shop:${shopId}`, line: { kind: 'STORE', storeId: shopId, masterProductId: p.id, quantity: 1 } };
  }
  const isleDashOption = (body: any, key: string) => body.sellers.find((s: any) => s.key === key).options.find((o: any) => o.method === 'ISLEDASH');

  it('lets only an admin set zones, validates them, and audits the change', async () => {
    const body = {
      parishes: [{ parish: 'Portland', isRural: true, isleDashAvailable: true }, { parish: 'St. Thomas', isRural: false, isleDashAvailable: false }],
      rates: [{ parishA: 'St. James', parishB: 'Kingston', feeJmd: 2800 }],
    };
    assert.equal((await call('PUT', '/admin/settings/isledash/zones', customer, body)).status, 403);
    assert.equal((await call('PUT', '/admin/settings/isledash/zones', admin, { ...body, rates: [...body.rates, { parishA: 'Kingston', parishB: 'St. James', feeJmd: 1 }] })).status, 400, 'same pair twice');
    assert.equal((await call('PUT', '/admin/settings/isledash/zones', admin, { ...body, rates: [{ parishA: 'Atlantis', parishB: 'Kingston', feeJmd: 1 }] })).status, 400);

    const saved = await call('PUT', '/admin/settings/isledash/zones', admin, body);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.parishes.length, 14);
    assert.deepEqual(saved.body.parishes.find((p: any) => p.parish === 'Portland'), { parish: 'Portland', isRural: true, isleDashAvailable: true });
    assert.deepEqual(saved.body.rates, [{ parishA: 'Kingston', parishB: 'St. James', feeJmd: '2800.00' }]);
    const audit = await prisma.auditEvent.findFirst({ where: { action: 'settings.isledash_zones_changed' }, orderBy: { createdAt: 'desc' } });
    assert.ok(audit);
  });

  it('prices checkout with the parish rate and surcharges, and keeps the calculation on the order', async () => {
    await call('PUT', '/admin/settings/isledash', admin, { ...SURCHARGES_OFF, fragileSurchargeJmd: 250, ruralSurchargeJmd: 400, fallbackFeeJmd: 300, extraItemPercent: 50 });
    const s = await kingstonShop({ isFragile: true });

    const toMoBay = await call('POST', '/orders/quote', undefined, { items: [s.line], deliveryParish: 'St. James' });
    const option = isleDashOption(toMoBay.body, s.key);
    assert.equal(option.feeJmd, '3050.00', '2800 parish rate + 250 fragile');
    assert.equal(option.parishRate, true);
    assert.deepEqual(option.charges, [{ label: 'Fragile handling', amountJmd: '250.00' }]);
    assert.match(option.detail, /Kingston to St\. James rate/);

    const toPortland = isleDashOption((await call('POST', '/orders/quote', undefined, { items: [s.line], deliveryParish: 'Portland' })).body, s.key);
    assert.equal(toPortland.feeJmd, '950.00', '300 fallback + 250 fragile + 400 rural');

    const res = await call('POST', '/orders/checkout', customer, {
      items: [s.line],
      deliveryMethods: { [s.key]: 'ISLEDASH' },
      deliveryAddress: '1 Port Antonio Road',
      deliveryParish: 'Portland',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: res.body.orders[0].id } });
    assert.equal(order.deliveryParish, 'Portland');
    const snap = order.isleDashQuote as any;
    assert.equal(snap.breakdown.basis, 'fallback');
    assert.deepEqual(snap.breakdown.charges.map((c: any) => c.key), ['fragile', 'rural']);
    assert.equal(snap.pricing.ruralSurchargeJmd, '400.00');
    assert.equal(snap.orderFeeJmd, '950.00');

    // A later rate change leaves the order as it was.
    await call('PUT', '/admin/settings/isledash', admin, { ruralSurchargeJmd: 900 });
    const again = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal((again.isleDashQuote as any).pricing.ruralSurchargeJmd, '400.00');
    assert.equal(Number(again.driverFeeJmd) + Number(again.isleDashCommissionJmd), 950);
  });

  it("doesn't offer IsleDash to an unserved parish, and falls back to the parish nearest the pin", async () => {
    const s = await kingstonShop();
    const res = await call('POST', '/orders/quote', undefined, { items: [s.line], deliveryParish: 'St. Thomas' });
    assert.equal(isleDashOption(res.body, s.key), undefined);
    assert.match(res.body.sellers[0].isleDashUnavailable, /St\. Thomas/);

    const byPin = await call('POST', '/orders/quote', undefined, { items: [s.line], deliveryLocation: { latitude: 18.18, longitude: -76.45 } });
    assert.equal(byPin.body.deliveryParish, 'Portland');
  });
});
