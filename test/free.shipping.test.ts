import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import {
  api,
  createLedgerAccount,
  createResellerStore,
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
import {
  FREE_SHIPPING_POLICY_VERSION,
  allocate,
  freeShippingBlocker,
  freeShippingProductData,
  fundDelivery,
  type FreeShippingRules,
} from '../src/lib/freeShipping.js';
import { refundOrder, releaseEscrowForOrder } from '../src/modules/ledger/ledger.service.js';
import { env } from '../src/env.js';

const d = (n: number) => new Decimal(n);

const RULES: FreeShippingRules = {
  offersIsleDash: true,
  offersSellerDelivery: false,
  freeShippingMethods: ['ISLEDASH'],
  freeShippingParishes: [],
  freeShippingMaxKm: null,
  freeShippingMinOrderJmd: null,
  freeShippingMaxWeightLb: null,
  freeShippingStartsAt: null,
  freeShippingEndsAt: null,
  freeShippingMaxFundedJmd: null,
};
const CTX = { method: 'ISLEDASH' as const, toParish: 'Kingston' as const, distanceKm: d(8), goodsJmd: d(5000), weightLb: d(4) };

describe('Vendor-funded free shipping (rules and money)', () => {
  it('has the business pay the free items’ part of the fee, up to its cap', () => {
    assert.deepEqual(fundDelivery(d(1500), d(0), null), { feeJmd: d(1500), customerJmd: d(0), vendorJmd: d(1500), capped: false });
    // A paid item alongside: the customer pays what the paid item alone would cost.
    const mixed = fundDelivery(d(2250), d(1500), null);
    assert.equal(mixed.vendorJmd.toNumber(), 750);
    assert.equal(mixed.customerJmd.toNumber(), 1500);
    const capped = fundDelivery(d(1500), d(0), d(1000));
    assert.equal(capped.vendorJmd.toNumber(), 1000);
    assert.equal(capped.customerJmd.toNumber(), 500);
    assert.equal(capped.capped, true);
  });

  it('shares an amount across orders to the cent', () => {
    const parts = allocate(d(1000), [d(1500), d(750), d(750)]);
    assert.deepEqual(parts.map((p) => p.toNumber()), [500, 250, 250]);
    const odd = allocate(d(100), [d(1), d(1), d(1)]);
    assert.equal(odd.reduce((s, p) => s.plus(p), d(0)).toNumber(), 100);
    assert.deepEqual(allocate(d(10), [d(0), d(0)]).map((p) => p.toNumber()), [0, 10]);
  });

  it('applies only to deliveries that meet the business’s rules', () => {
    assert.equal(freeShippingBlocker(RULES, CTX), null);
    assert.match(freeShippingBlocker(RULES, { ...CTX, method: 'SELLER_DELIVERY' })!, /only by IsleDash/);
    assert.match(freeShippingBlocker({ ...RULES, freeShippingMinOrderJmd: d(6000) }, CTX)!, /6,000 or more/);
    assert.match(freeShippingBlocker({ ...RULES, freeShippingParishes: ['St. Andrew'] }, CTX)!, /only to St\. Andrew/);
    assert.equal(freeShippingBlocker({ ...RULES, freeShippingParishes: ['Kingston'] }, CTX), null);
    assert.match(freeShippingBlocker({ ...RULES, freeShippingMaxKm: d(5) }, CTX)!, /within 5 km/);
    assert.match(freeShippingBlocker({ ...RULES, freeShippingMaxKm: d(5) }, { ...CTX, distanceKm: null })!, /add a map pin/);
    assert.match(freeShippingBlocker({ ...RULES, freeShippingMaxWeightLb: d(3) }, CTX)!, /up to 3 lb/);
    assert.match(freeShippingBlocker({ ...RULES, freeShippingEndsAt: new Date(Date.now() - 1000) }, CTX)!, /ended/);
    assert.match(freeShippingBlocker({ ...RULES, freeShippingStartsAt: new Date(Date.now() + 86_400_000) }, CTX)!, /starts/);
    // A method the business has stopped offering doesn't count.
    assert.match(freeShippingBlocker({ ...RULES, offersIsleDash: false }, CTX)!, /no delivery method/);
  });

  it('needs the current policy acknowledged to turn free shipping on', () => {
    assert.throws(() => freeShippingProductData({ offersFreeShipping: true }, null, 'u'), /accept the free shipping terms/);
    assert.throws(() => freeShippingProductData({ offersFreeShipping: true, freeShippingAcknowledged: true, freeShippingPolicyVersion: 'old' }, null, 'u'));
    const on = freeShippingProductData({ offersFreeShipping: true, freeShippingAcknowledged: true, freeShippingPolicyVersion: FREE_SHIPPING_POLICY_VERSION }, null, 'u');
    assert.equal(on.enabled, true);
    assert.equal(on.data.freeShippingPolicyVersion, FREE_SHIPPING_POLICY_VERSION);
    // Already agreed to this version: no need to again.
    assert.deepEqual(freeShippingProductData({ offersFreeShipping: true }, { offersFreeShipping: true, freeShippingPolicyVersion: FREE_SHIPPING_POLICY_VERSION }, 'u'), { data: { offersFreeShipping: true }, enabled: false });
    // A newer policy: agree again.
    assert.throws(() => freeShippingProductData({ offersFreeShipping: true }, { offersFreeShipping: true, freeShippingPolicyVersion: '2000-01-01' }, 'u'));
    assert.deepEqual(freeShippingProductData({ offersFreeShipping: false }, null, 'u').data, { offersFreeShipping: false });
  });
});

describe('Vendor-funded free shipping (API)', () => {
  let server: TestServer;
  let customer: TestUser, admin: TestUser;
  // A flat J$1,500 IsleDash fee (no map pins, so the fallback fee), extra items at 50%, 80/20 split.
  const FLAT = { baseFeeJmd: 1500, fallbackFeeJmd: 1500, extraItemPercent: 50, driverSharePercent: 80, includedWeightLb: 0, perPoundJmd: 0 };
  const RESET = { baseFeeJmd: 300, fallbackFeeJmd: 300, extraItemPercent: 50, driverSharePercent: 100, includedWeightLb: 0, perPoundJmd: 0 };
  const ACK = { offersFreeShipping: true, freeShippingAcknowledged: true, freeShippingPolicyVersion: FREE_SHIPPING_POLICY_VERSION };

  before(async () => {
    server = await startServer();
    [customer, admin] = await Promise.all([createUser('CUSTOMER'), createUser('ADMIN')]);
    await ensurePlatformAccount();
    Object.assign(env, { WIPAY_API_KEY: 'test-wipay-key', ENABLE_WIPAY_WEBHOOKS: true, ENABLE_ESCROW_RELEASE: true, ENABLE_INTERNAL_REFUNDS: true });
    const set = await call('PUT', '/admin/settings/isledash', admin, FLAT);
    assert.equal(set.status, 200, JSON.stringify(set.body));
  });
  after(async () => {
    Object.assign(env, { WIPAY_API_KEY: '', ENABLE_WIPAY_WEBHOOKS: false, ENABLE_ESCROW_RELEASE: false, ENABLE_INTERNAL_REFUNDS: false });
    await call('PUT', '/admin/settings/isledash', admin, RESET);
    await server.close();
  });

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });

  async function shopWith(products: { priceJmd: number; free: boolean }[]) {
    const owner = await createUser('STORE');
    const account = await createLedgerAccount(owner.id, 'STORE');
    const shopId = await createShop(owner.id);
    await call('PUT', `/shop/${shopId}/delivery-options`, owner, { offersIsleDash: true, offersSellerDelivery: false, offersPickup: true });
    const ids = [];
    for (const [i, p] of products.entries()) {
      const created = await prisma.shopProduct.create({
        data: { shopId, sku: `SKU-${randomUUID()}`, title: `Item ${i}`, category: 'Home', priceJmd: p.priceJmd, stockQuantity: 10, offersFreeShipping: p.free },
      });
      ids.push(created.id);
    }
    const line = (id: string, quantity = 1) => ({ kind: 'STORE', storeId: shopId, masterProductId: id, quantity });
    return { owner, account, shopId, ids, line, key: `shop:${shopId}` };
  }
  const isleDash = (quote: any, key: string) => quote.body.sellers.find((s: any) => s.key === key).options.find((o: any) => o.method === 'ISLEDASH');
  const checkout = (key: string, items: object[], method = 'ISLEDASH') =>
    call('POST', '/orders/checkout', customer, { items, deliveryMethods: { [key]: method }, deliveryAddress: '1 Main Street', deliveryParish: 'Kingston' });
  const balance = async (id: string) => {
    const a = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id } });
    return { pending: Number(a.pendingBalanceJmd), available: Number(a.availableBalanceJmd) };
  };

  it('needs the acknowledgment to offer free shipping, stores it, and audits it', async () => {
    const owner = await createUser('STORE');
    const shopId = await createShop(owner.id);
    const product = { shopId, title: 'Lamp', category: 'Home', priceJmd: 2000, stockQuantity: 5, images: ['https://example.com/a.jpg'] };

    const policy = await call('GET', '/shipping/free-shipping/policy', owner);
    assert.equal(policy.body.version, FREE_SHIPPING_POLICY_VERSION);
    assert.match(policy.body.acknowledgment, /deducted from your vendor earnings/);

    assert.equal((await call('POST', '/shop/products', owner, { ...product, offersFreeShipping: true })).status, 400);
    const created = await call('POST', '/shop/products', owner, { ...product, ...ACK });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.offersFreeShipping, true);
    assert.equal(created.body.freeShippingPolicyVersion, FREE_SHIPPING_POLICY_VERSION);
    assert.equal(created.body.freeShippingAcknowledgedBy, owner.id);
    assert.ok(created.body.freeShippingAcknowledgedAt);
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'product.free_shipping_enabled', targetId: created.body.id } }));

    // Off and back on again under the same policy: no new acknowledgment needed.
    assert.equal((await call('PATCH', `/shop/products/${created.body.id}`, owner, { offersFreeShipping: false })).body.offersFreeShipping, false);
    assert.equal((await call('PATCH', `/shop/products/${created.body.id}`, owner, { offersFreeShipping: true })).status, 400, 'turned off, so agree again');
    assert.equal((await call('PATCH', `/shop/products/${created.body.id}`, owner, ACK)).body.offersFreeShipping, true);
    assert.equal((await call('PATCH', `/shop/products/${created.body.id}`, owner, { offersFreeShipping: true, title: 'Lamp 2' })).status, 200);
  });

  it('lets warehouse staff edit products but not offer free shipping', async () => {
    const owner = await createUser('WAREHOUSE');
    const warehouseId = await createWarehouse(owner.id);
    const staff = await createUser('WAREHOUSE');
    await prisma.warehouseMember.create({ data: { warehouseId, userId: staff.id, role: 'STAFF' } });
    const product = { warehouseId, title: 'Chair', category: 'Furniture', wholesalePriceJmd: 5000, stockQuantity: 2, images: ['https://example.com/a.jpg'] };
    assert.equal((await call('POST', '/warehouse/products', staff, { ...product, ...ACK })).status, 403);
    const created = await call('POST', '/warehouse/products', staff, product);
    assert.equal(created.status, 201);
    assert.equal((await call('PATCH', `/warehouse/products/${created.body.id}`, staff, ACK)).status, 403);
    const byOwner = await call('PATCH', `/warehouse/products/${created.body.id}`, owner, ACK);
    assert.equal(byOwner.status, 200);
    assert.equal(byOwner.body.offersFreeShipping, true);
    // Already on: staff can still edit other fields.
    assert.equal((await call('PATCH', `/warehouse/products/${created.body.id}`, staff, { stockQuantity: 9 })).status, 200);
  });

  it('runs the epic’s example: free to the customer, J$1,500 from the vendor, J$1,200 to the driver', async () => {
    const shop = await shopWith([{ priceJmd: 10_000, free: true }]);

    const quote = await call('POST', '/orders/quote', undefined, { items: [shop.line(shop.ids[0])], deliveryParish: 'Kingston' });
    const option = isleDash(quote, shop.key);
    assert.equal(option.feeJmd, '0.00');
    assert.equal(option.fullFeeJmd, '1500.00');
    assert.deepEqual(option.freeShipping, { applies: true, sellerPaysJmd: '1500.00', capped: false, reason: null, blocked: null });
    assert.ok(quote.body.sellers[0].freeShippingTerms.length > 0);
    assert.equal(quote.body.items[0].freeShipping, true);

    const res = await checkout(shop.key, [shop.line(shop.ids[0])]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = res.body.orders[0];
    const commission = Number(order.platformCommissionJmd);
    assert.equal(Number(order.totalPaidJmd), 10_000 + commission, 'no delivery charge to the customer');
    assert.equal(Number(order.vendorShippingJmd), 1500);
    assert.equal(Number(order.driverFeeJmd), 1200);
    assert.equal(Number(order.isleDashCommissionJmd), 300);
    assert.equal(order.shippingFunding.vendorJmd, '1500.00');
    assert.equal(order.shippingFunding.freeShippingApplied, true);
    assert.equal(order.items[0].freeShipping, true);

    await payOrders(server, [order.id]);
    const legs = await prisma.ledgerTransaction.findMany({ where: { orderId: order.id }, include: { recipientAccount: true } });
    const leg = (type: string) => Number(legs.find((l) => l.recipientAccount.accountType === type)!.amountJmd);
    assert.equal(leg('STORE'), 8500, 'J$10,000 less the J$1,500 delivery');
    assert.equal(leg('PLATFORM'), commission + 1500, 'the whole fee is held for the driver and IsleVendor');
    assert.equal(leg('STORE') + leg('PLATFORM'), Number(order.totalPaidJmd), 'the legs add up to what the customer paid');
    assert.deepEqual(await balance(shop.account.id), { pending: 8500, available: 0 });

    // Delivered: the driver gets their 80%, the vendor its 8,500.
    const driver = await createUser('DRIVER');
    await prisma.order.update({ where: { id: order.id }, data: { driverId: driver.id, status: 'DELIVERED' } });
    await prisma.$transaction((tx) => releaseEscrowForOrder(tx, order.id));
    assert.deepEqual(await balance(shop.account.id), { pending: 0, available: 8500 });
    const driverAccount = await prisma.ledgerAccount.findFirstOrThrow({ where: { userId: driver.id, accountType: 'DRIVER' } });
    assert.equal(Number(driverAccount.availableBalanceJmd), 1200);
  });

  it('charges the customer for the paid items’ delivery and the vendor for the rest', async () => {
    const shop = await shopWith([{ priceJmd: 5000, free: true }, { priceJmd: 5000, free: false }]);
    // Two items: J$1,500 + J$750. Without the free one it would be J$1,500.
    const res = await checkout(shop.key, [shop.line(shop.ids[0]), shop.line(shop.ids[1])]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = res.body.orders[0];
    assert.equal(Number(order.vendorShippingJmd), 750);
    assert.equal(Number(order.driverFeeJmd), 1800, '80% of the full J$2,250');
    assert.equal(Number(order.totalPaidJmd), 10_000 + Number(order.platformCommissionJmd) + 1500);
    assert.deepEqual(order.items.map((i: any) => i.freeShipping).sort(), [false, true]);
  });

  it('follows the business’s rules, and tells the customer when free shipping doesn’t apply', async () => {
    const shop = await shopWith([{ priceJmd: 2000, free: true }]);
    const rules = { freeShippingMethods: ['ISLEDASH'], freeShippingMinOrderJmd: 5000 };
    assert.equal((await call('PUT', `/shipping/free-shipping/shop/${shop.shopId}`, await createUser('STORE'), rules)).status, 403);
    assert.equal((await call('PUT', `/shipping/free-shipping/shop/${shop.shopId}`, shop.owner, { freeShippingMethods: [] })).status, 400);
    assert.equal(
      (await call('PUT', `/shipping/free-shipping/shop/${shop.shopId}`, shop.owner, { ...rules, freeShippingStartsAt: '2027-02-01', freeShippingEndsAt: '2027-01-01' })).status,
      400,
    );
    const saved = await call('PUT', `/shipping/free-shipping/shop/${shop.shopId}`, shop.owner, rules);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.rules.freeShippingMinOrderJmd, '5000');
    assert.ok(saved.body.terms.some((t: string) => /5,000 or more/.test(t)));
    assert.ok(await prisma.auditEvent.findFirst({ where: { action: 'free_shipping.rules_changed', targetId: shop.shopId } }));

    // Under the minimum: the customer pays, and is told why.
    const quote = await call('POST', '/orders/quote', undefined, { items: [shop.line(shop.ids[0])], deliveryParish: 'Kingston' });
    const option = isleDash(quote, shop.key);
    assert.equal(option.feeJmd, '1500.00');
    assert.equal(option.freeShipping.applies, false);
    assert.match(option.freeShipping.reason, /5,000 or more/);
    const under = await checkout(shop.key, [shop.line(shop.ids[0])]);
    assert.equal(Number(under.body.orders[0].vendorShippingJmd), 0);
    assert.equal(under.body.orders[0].shippingFunding.notAppliedReason, option.freeShipping.reason);

    // Over it, with a J$1,000 cap: the vendor pays J$1,000 and the customer J$500.
    await call('PUT', `/shipping/free-shipping/shop/${shop.shopId}`, shop.owner, { ...rules, freeShippingMaxFundedJmd: 1000 });
    const over = await checkout(shop.key, [shop.line(shop.ids[0], 3)]);
    assert.equal(over.status, 201, JSON.stringify(over.body));
    assert.equal(Number(over.body.orders[0].vendorShippingJmd), 1000);
    assert.equal(over.body.orders[0].shippingFunding.delivery.capped, true);
  });

  it('shows the badge on listings only while the offer is live', async () => {
    const shop = await shopWith([{ priceJmd: 3000, free: true }]);
    const listing = async () => (await call('GET', `/commerce/listings/${shop.ids[0]}`)).body;
    assert.ok((await listing()).freeShipping?.terms.length);
    assert.equal((await listing()).masterProduct.freeShippingAcknowledgedBy, undefined, 'who agreed stays private');
    await call('PUT', `/shipping/free-shipping/shop/${shop.shopId}`, shop.owner, { freeShippingMethods: ['ISLEDASH'], freeShippingEndsAt: new Date(Date.now() - 60_000).toISOString() });
    assert.equal((await listing()).freeShipping, null);
  });

  it('blocks a checkout the vendor can’t cover, without charging the customer instead, and tells the vendor', async () => {
    // J$500 earnings can't cover a J$1,500 delivery.
    const shop = await shopWith([{ priceJmd: 500, free: true }]);
    const quote = await call('POST', '/orders/quote', undefined, { items: [shop.line(shop.ids[0])], deliveryParish: 'Kingston' });
    assert.match(isleDash(quote, shop.key).freeShipping.blocked, /can't cover free delivery/);

    const res = await checkout(shop.key, [shop.line(shop.ids[0])]);
    assert.equal(res.status, 409);
    assert.match(res.body.error ?? res.body.message, /can't cover free delivery/);
    assert.equal((await prisma.shopProduct.findUniqueOrThrow({ where: { id: shop.ids[0] } })).stockQuantity, 10, 'nothing reserved');
    assert.equal(await prisma.order.count({ where: { shopId: shop.shopId } }), 0);

    const view = await call('GET', `/shipping/free-shipping/shop/${shop.shopId}`, shop.owner);
    assert.equal(view.body.blockedCheckouts.length, 1);
    assert.equal(view.body.blockedCheckouts[0].metadata.vendorJmd, '1500.00');
    assert.deepEqual(view.body.blockedCheckouts[0].metadata.products, ['Item 0']);

    // Pickup is still fine.
    assert.equal((await checkout(shop.key, [shop.line(shop.ids[0])], 'PICKUP')).status, 201);
  });

  it('takes a reseller order’s free shipping from the warehouse, not the reseller', async () => {
    const warehouseOwner = await createUser('WAREHOUSE');
    const warehouseAccount = await createLedgerAccount(warehouseOwner.id, 'WAREHOUSE');
    const warehouseId = await createWarehouse(warehouseOwner.id);
    await call('PUT', `/warehouse/${warehouseId}/delivery-options`, warehouseOwner, { offersIsleDash: true, offersSellerDelivery: false, offersPickup: false });
    const reseller = await createUser('RESELLER');
    const resellerAccount = await createLedgerAccount(reseller.id, 'RESELLER');
    const storeId = await createResellerStore(reseller.id);
    const product = await prisma.masterProduct.create({
      data: { warehouseId, sku: `SKU-${randomUUID()}`, title: 'Fan', category: 'Home', wholesalePriceJmd: 8000, stockQuantity: 5, offersFreeShipping: true },
    });
    await prisma.storeListing.create({ data: { storeId, masterProductId: product.id, retailPriceJmd: 9000 } });

    const key = `warehouse:${warehouseId}`;
    const res = await checkout(key, [{ kind: 'AFFILIATE', storeId, masterProductId: product.id, quantity: 1 }]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = res.body.orders[0];
    assert.equal(Number(order.vendorShippingJmd), 1500);
    await payOrders(server, [order.id]);
    assert.equal((await balance(warehouseAccount.id)).pending, 8000 - 1500);
    assert.equal((await balance(resellerAccount.id)).pending, Number(order.resellerMarginJmd), 'the reseller’s margin is untouched');

    // A refund unwinds every leg back to nothing.
    await refundOrder(order.id, admin.id, 'test');
    assert.deepEqual(await balance(warehouseAccount.id), { pending: 0, available: 0 });
    assert.deepEqual(await balance(resellerAccount.id), { pending: 0, available: 0 });
  });

  it('previews what the vendor would pay and net for a free-shipping product', async () => {
    const shop = await shopWith([]);
    const body = { from: { kind: 'shop', id: shop.shopId }, destinationParish: 'Kingston', quantity: 1, weightLb: 1, offersFreeShipping: true };
    const fine = await call('POST', '/shipping/preview', shop.owner, { ...body, priceJmd: 4000 });
    assert.equal(fine.status, 200, JSON.stringify(fine.body));
    assert.deepEqual(fine.body.freeShipping, { applies: true, reason: null, customerPaysJmd: '0.00', sellerPaysJmd: '1500.00', capped: false, proceedsJmd: '4000.00', netJmd: '2500.00' });
    const short = await call('POST', '/shipping/preview', shop.owner, { ...body, priceJmd: 1000 });
    assert.equal(short.body.freeShipping.netJmd, '-500.00');
    assert.ok(short.body.warnings.some((w: string) => /wouldn't cover the free delivery/.test(w)));
  });
});
