import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { api, createLedgerAccount, createShop, createUser, ensurePlatformAccount, prisma, startServer, type TestServer, type TestUser } from './helpers.js';
import { env } from '../src/env.js';
import { FREE_SHIPPING_POLICY_VERSION } from '../src/lib/freeShipping.js';

// Per-item delivery choices and couriers at checkout (lib/itemDelivery.ts):
// a business's couriers are options buyers can pick, at their own price;
// each item may untick ways it can't ship; free shipping may name its shipper.
describe('item delivery choices', () => {
  let server: TestServer;
  let customer: TestUser;
  const ACK = { offersFreeShipping: true, freeShippingAcknowledged: true, freeShippingPolicyVersion: FREE_SHIPPING_POLICY_VERSION };

  before(async () => {
    server = await startServer();
    customer = await createUser('CUSTOMER');
    await ensurePlatformAccount();
    Object.assign(env, { WIPAY_API_KEY: 'test-wipay-key', ENABLE_WIPAY_WEBHOOKS: true });
  });
  after(async () => {
    Object.assign(env, { WIPAY_API_KEY: '', ENABLE_WIPAY_WEBHOOKS: false });
    await server.close();
  });

  const call = (method: string, path: string, user?: TestUser, body?: unknown) => api(server, path, { method, token: user?.token, body });

  /** An approved shop offering IsleDash, its own delivery (J$800, extra items at 50%) and pickup, with two couriers. */
  async function shop(delivery: object = {}) {
    const owner = await createUser('STORE');
    await createLedgerAccount(owner.id, 'STORE');
    const shopId = await createShop(owner.id);
    const put = await call('PUT', `/shop/${shopId}/delivery-options`, owner, {
      offersIsleDash: true,
      offersSellerDelivery: true,
      sellerDeliveryFeeJmd: 800,
      offersPickup: true,
      ...delivery,
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const courier = async (body: object) => {
      const res = await call('POST', `/logistics/shop/${shopId}/couriers`, owner, body);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body.id as string;
    };
    const knutsford = await courier({ companyName: 'Knutsford Express', rateMethod: 'FIXED', fixedFeeJmd: 600, deliveryTime: 'Next day', offeredAtCheckout: true });
    const hidden = await courier({ companyName: 'Back Office Couriers', rateMethod: 'FIXED', fixedFeeJmd: 300 });
    const item = async (data: object = {}) =>
      prisma.shopProduct.create({ data: { shopId, sku: `SKU-${randomUUID()}`, title: 'Lamp', category: 'Home', priceJmd: 1000, stockQuantity: 10, ...data } });
    const line = (id: string, quantity = 1) => ({ kind: 'STORE', storeId: shopId, masterProductId: id, quantity });
    return { owner, shopId, knutsford, hidden, item, line, key: `shop:${shopId}` };
  }

  const quote = (items: object[]) => call('POST', '/orders/quote', undefined, { items, deliveryParish: 'Kingston' });
  const optionsOf = (res: any, key: string) => res.body.sellers.find((s: any) => s.key === key).options;
  const checkout = (items: object[], key: string, method: string) =>
    call('POST', '/orders/checkout', customer, { items, deliveryMethods: { [key]: method }, deliveryAddress: '1 Main Street', deliveryParish: 'Kingston' });

  it('offers couriers switched on for checkout, at their price, between own delivery and pickup', async () => {
    const s = await shop();
    const p = await s.item();
    const res = await quote([s.line(p.id, 2)]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const options = optionsOf(res, s.key);
    assert.deepEqual(
      options.map((o: any) => o.method),
      ['ISLEDASH', 'SELLER_DELIVERY', `COURIER:${s.knutsford}`, 'PICKUP'],
      'the courier not shown to buyers stays out',
    );
    const k = options[2];
    assert.equal(k.label, 'Knutsford Express');
    assert.equal(k.detail, 'Next day');
    assert.equal(k.feeJmd, '600.00', 'one price for the whole delivery, however many items');
    assert.deepEqual(k.courier, { id: s.knutsford, name: 'Knutsford Express', deliveryTime: 'Next day' });
  });

  it("won't show a courier that quotes each time", async () => {
    const s = await shop();
    const res = await call('POST', `/logistics/shop/${s.shopId}/couriers`, s.owner, { companyName: 'Ask Us', rateMethod: 'CUSTOM', offeredAtCheckout: true });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /no price to show/);
  });

  it('places a courier order as the seller’s own delivery, with the courier recorded', async () => {
    const s = await shop();
    const p = await s.item();
    const res = await checkout([s.line(p.id)], s.key, `COURIER:${s.knutsford}`);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: res.body.orders[0].id } });
    assert.equal(order.deliveryMethod, 'SELLER_DELIVERY');
    assert.equal(order.courierProviderId, s.knutsford);
    assert.equal(order.courierName, 'Knutsford Express');
    assert.equal(Number(order.sellerDeliveryFeeJmd), 600, 'the fee is the business’s: it pays the courier');
    assert.equal(Number(order.driverFeeJmd), 0);
    assert.equal(Number(order.totalPaidJmd), 1050 + 600, 'goods with the 5% service fee, plus the courier');

    const hidden = await checkout([s.line(p.id)], s.key, `COURIER:${s.hidden}`);
    assert.equal(hidden.status, 400, 'a courier not offered to buyers can’t be chosen');
    assert.equal((await checkout([s.line(p.id)], s.key, `COURIER:${randomUUID()}`)).status, 400);
  });

  it('leaves out ways an item can’t ship, and says when items have none in common', async () => {
    const s = await shop();
    const sofa = await s.item({ title: 'Sofa', blockedDeliveryMethods: ['PICKUP', 'ISLEDASH'], blockedCourierIds: [s.knutsford] });
    const res = await quote([s.line(sofa.id)]);
    assert.deepEqual(optionsOf(res, s.key).map((o: any) => o.method), ['SELLER_DELIVERY']);
    assert.equal(res.body.sellers[0].isleDashUnavailable, null);

    const blocked = await checkout([s.line(sofa.id)], s.key, 'PICKUP');
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /Sofa can't ship that way/);

    // A cart: only what every item allows.
    const cake = await s.item({ title: 'Cake', blockedDeliveryMethods: ['SELLER_DELIVERY'] });
    const both = await quote([s.line(sofa.id), s.line(cake.id)]);
    const seller = both.body.sellers[0];
    assert.deepEqual(seller.options, []);
    assert.match(seller.optionsUnavailableReason, /can't ship together/);
  });

  it('ships free only by the item’s own free shipper, and tells the buyer which', async () => {
    const s = await shop();
    const p = await s.item({ title: 'Kettle', offersFreeShipping: true, freeShippingOption: `COURIER:${s.knutsford}` });
    const options = optionsOf(await quote([s.line(p.id)]), s.key);
    const byCourier = options.find((o: any) => o.method === `COURIER:${s.knutsford}`);
    assert.equal(byCourier.feeJmd, '0.00');
    assert.equal(byCourier.fullFeeJmd, '600.00');
    assert.equal(byCourier.freeShipping.applies, true);
    assert.equal(byCourier.freeShipping.sellerPaysJmd, '600.00');

    const own = options.find((o: any) => o.method === 'SELLER_DELIVERY');
    assert.equal(own.feeJmd, '800.00', 'other shippers are at full price — the buyer may pay for one');
    assert.equal(own.freeShipping.applies, false);
    assert.equal(own.freeShipping.reason, 'Kettle ships free only with Knutsford Express');

    const placed = await checkout([s.line(p.id)], s.key, `COURIER:${s.knutsford}`);
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.body.orders[0].id } });
    assert.equal(Number(order.totalPaidJmd), 1050, 'the buyer pays nothing for delivery');
    assert.equal(Number(order.vendorShippingJmd), 600, 'the business pays the courier’s fee');
  });

  it('checks an item’s choices when it’s saved', async () => {
    const s = await shop();
    const base = { shopId: s.shopId, title: 'Chair', category: 'Home', priceJmd: 2000, stockQuantity: 5, images: ['https://example.com/a.jpg'] };
    const create = (body: object) => call('POST', '/shop/products', s.owner, { ...base, ...body });

    const none = await create({ blockedDeliveryMethods: ['ISLEDASH', 'SELLER_DELIVERY', 'PICKUP'], blockedCourierIds: [s.knutsford] });
    assert.equal(none.status, 400);
    assert.match(none.body.error, /at least one way/);
    assert.equal((await create({ blockedCourierIds: [randomUUID()] })).status, 400, 'not one of its couriers');
    const freeBlocked = await create({ ...ACK, freeShippingOption: `COURIER:${s.knutsford}`, blockedCourierIds: [s.knutsford] });
    assert.equal(freeBlocked.status, 400);
    assert.match(freeBlocked.body.error, /Free shipping has to be by a way this item ships/);

    const ok = await create({ ...ACK, freeShippingOption: `COURIER:${s.knutsford}`, blockedDeliveryMethods: ['PICKUP'] });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.freeShippingOption, `COURIER:${s.knutsford}`);
    assert.deepEqual(ok.body.blockedDeliveryMethods, ['PICKUP']);

    // Turning free shipping off clears its shipper; other choices stay.
    const off = await call('PATCH', `/shop/products/${ok.body.id}`, s.owner, { offersFreeShipping: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.freeShippingOption, null);
    assert.deepEqual(off.body.blockedDeliveryMethods, ['PICKUP']);
    // An edit that doesn't touch delivery leaves it alone.
    const renamed = await call('PATCH', `/shop/products/${ok.body.id}`, s.owner, { title: 'Armchair' });
    assert.deepEqual(renamed.body.blockedDeliveryMethods, ['PICKUP']);
  });

  it('lists the business’s shippers for the item form', async () => {
    const s = await shop();
    const res = await call('GET', `/logistics/shop/${s.shopId}/item-shippers`, s.owner);
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.shippers.map((x: any) => [x.key, x.price, x.available]),
      [
        ['ISLEDASH', "IsleVendor's rate, by distance and weight", true],
        ['SELLER_DELIVERY', "J$800 per delivery, unless you set this item's own", true],
        [`COURIER:${s.knutsford}`, 'J$600 per delivery', true],
        ['PICKUP', 'Free — the customer collects', true],
      ],
    );
    assert.equal(res.body.shippers[1].defaultFeeJmd, '800');

    // Ways the shop hasn't turned on still show, as unavailable; its own delivery is always there.
    const pickupOnly = await shop({ offersIsleDash: false, offersSellerDelivery: false, sellerDeliveryFeeJmd: null });
    const other = await call('GET', `/logistics/shop/${pickupOnly.shopId}/item-shippers`, pickupOnly.owner);
    const byKey = Object.fromEntries(other.body.shippers.map((x: any) => [x.key, x]));
    assert.equal(byKey.ISLEDASH.available, false);
    assert.equal(byKey.SELLER_DELIVERY.available, true);
    assert.equal(byKey.SELLER_DELIVERY.defaultFeeJmd, null);
    assert.equal(byKey.SELLER_DELIVERY.price, 'Set this item’s delivery cost');
    assert.deepEqual(res.body.notAtCheckout.map((c: any) => c.label), ['Back Office Couriers']);
    assert.equal((await call('GET', `/logistics/shop/${s.shopId}/item-shippers`, await createUser('STORE'))).status, 403);
  });

  it('prices own delivery by the item’s own fee — the highest in a cart, extra items at the shop’s percent', async () => {
    const s = await shop();
    const ownFee = async (items: object[]) => optionsOf(await quote(items), s.key).find((o: any) => o.method === 'SELLER_DELIVERY');
    const bulky = await s.item({ title: 'Bulky', ownDeliveryFeeJmd: 1200 });
    const small = await s.item({ title: 'Small', ownDeliveryFeeJmd: 500 });
    const plain = await s.item({ title: 'Plain' });

    assert.equal((await ownFee([s.line(bulky.id)])).feeJmd, '1200.00', 'its own fee, not the shop’s J$800');
    assert.equal((await ownFee([s.line(small.id)])).feeJmd, '500.00');
    assert.equal((await ownFee([s.line(plain.id)])).feeJmd, '800.00', 'no fee of its own: the shop’s');
    assert.equal((await ownFee([s.line(small.id), s.line(bulky.id)])).feeJmd, '1800.00', 'the highest (J$1,200), plus 50% of it for the second item');
    assert.equal((await ownFee([s.line(small.id), s.line(plain.id)])).feeJmd, '1200.00', 'the shop’s J$800 is the highest here');

    const placed = await checkout([s.line(small.id), s.line(bulky.id)], s.key, 'SELLER_DELIVERY');
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.body.orders[0].id } });
    assert.equal(Number(order.sellerDeliveryFeeJmd), 1800);
  });

  it('offers own delivery for an item with its own fee even when the shop has none', async () => {
    const s = await shop({ offersSellerDelivery: false, sellerDeliveryFeeJmd: null });
    const priced = await s.item({ title: 'Table', ownDeliveryFeeJmd: 700 });
    const plain = await s.item({ title: 'Mug' });
    const methods = async (items: object[]) => optionsOf(await quote(items), s.key).map((o: any) => o.method);

    assert.ok((await methods([s.line(priced.id)])).includes('SELLER_DELIVERY'));
    assert.ok(!(await methods([s.line(plain.id)])).includes('SELLER_DELIVERY'), 'no fee anywhere: not offered');
    assert.ok(!(await methods([s.line(priced.id), s.line(plain.id)])).includes('SELLER_DELIVERY'), 'only if every item can go that way');

    const placed = await checkout([s.line(priced.id)], s.key, 'SELLER_DELIVERY');
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.body.orders[0].id } });
    assert.equal(Number(order.sellerDeliveryFeeJmd), 700);
    assert.equal((await checkout([s.line(plain.id)], s.key, 'SELLER_DELIVERY')).status, 400);
  });

  it('saves an item’s own-delivery fee, and clears it when own delivery is unticked', async () => {
    const s = await shop({ offersIsleDash: false, offersSellerDelivery: false, sellerDeliveryFeeJmd: null });
    const base = { shopId: s.shopId, title: 'Desk', category: 'Home', priceJmd: 5000, stockQuantity: 5, images: ['https://example.com/a.jpg'], blockedCourierIds: [s.knutsford] };
    const create = (body: object) => call('POST', '/shop/products', s.owner, { ...base, ...body });

    // Pickup unticked, and no fee: nothing left.
    const none = await create({ blockedDeliveryMethods: ['PICKUP'] });
    assert.equal(none.status, 400);
    assert.match(none.body.error, /at least one way/);

    const ok = await create({ blockedDeliveryMethods: ['PICKUP'], ownDeliveryFeeJmd: 950 });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(Number(ok.body.ownDeliveryFeeJmd), 950);

    const unticked = await call('PATCH', `/shop/products/${ok.body.id}`, s.owner, { blockedDeliveryMethods: ['SELLER_DELIVERY'] });
    assert.equal(unticked.status, 200, JSON.stringify(unticked.body));
    assert.equal(unticked.body.ownDeliveryFeeJmd, null);
  });
});
