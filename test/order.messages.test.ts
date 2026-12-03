import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  api,
  closeSockets,
  createDriver,
  createOrder,
  createResellerStore,
  createShop,
  createUser,
  createWarehouse,
  nextEvent,
  openSocket,
  prisma,
  startServer,
  type TestServer,
  type TestUser,
} from './helpers.js';

// Private two-person chats about an order (/api/messages).
describe('order messages', () => {
  let server: TestServer;
  let customer: TestUser, outsider: TestUser, warehouseOwner: TestUser, warehouseStaff: TestUser, reseller: TestUser, shopOwner: TestUser;
  let driver: TestUser, nextDriver: TestUser;
  let affiliateOrderId: string, shopOrderId: string, unpaidOrderId: string, oldOrderId: string;

  before(async () => {
    server = await startServer();
    [customer, outsider, warehouseOwner, warehouseStaff, reseller, shopOwner] = await Promise.all([
      createUser('CUSTOMER'),
      createUser('CUSTOMER'),
      createUser('WAREHOUSE'),
      createUser('WAREHOUSE'),
      createUser('RESELLER'),
      createUser('STORE'),
    ]);
    [driver, nextDriver] = await Promise.all([createDriver(), createDriver()]);
    const warehouseId = await createWarehouse(warehouseOwner.id);
    await prisma.warehouseMember.create({ data: { warehouseId, userId: warehouseStaff.id, role: 'STAFF' } });
    const resellerStoreId = await createResellerStore(reseller.id);
    const shopId = await createShop(shopOwner.id);

    affiliateOrderId = (await createOrder({ customerId: customer.id, warehouseId, resellerStoreId, driverId: driver.id, status: 'PICKED_UP' })).id;
    shopOrderId = (await createOrder({ customerId: customer.id, shopId, status: 'PACKING' })).id;
    unpaidOrderId = (await createOrder({ customerId: customer.id, shopId, status: 'AWAITING_PAYMENT' })).id;
    const old = await createOrder({ customerId: customer.id, shopId, driverId: driver.id, status: 'DELIVERED' });
    oldOrderId = old.id;
    await prisma.order.update({ where: { id: old.id }, data: { deliveredAt: new Date(Date.now() - 8 * 86_400_000) } });
  });

  after(() => {
    closeSockets();
    return server.close();
  });

  const send = (orderId: string, as: string, to: string, user: TestUser, body = 'Hello') =>
    api(server, `/messages/orders/${orderId}/${as}/${to}`, { method: 'POST', token: user.token, body: { body } });
  const read = (orderId: string, as: string, to: string, user: TestUser, query = '') => api(server, `/messages/orders/${orderId}/${as}/${to}${query}`, { token: user.token });

  it('lists who each person on the order can message', async () => {
    const forCustomer = await api(server, `/messages/orders/${affiliateOrderId}`, { token: customer.token });
    assert.equal(forCustomer.status, 200);
    assert.deepEqual(forCustomer.body.chats.map((c: { with: string }) => c.with).sort(), ['DRIVER', 'RESELLER', 'SELLER']);
    const driverChat = forCustomer.body.chats.find((c: { with: string }) => c.with === 'DRIVER');
    assert.ok(driverChat.withName && !driverChat.withName.includes(' '), 'driver by first name only');
    assert.ok(!JSON.stringify(forCustomer.body).includes('@'), 'no emails anywhere');

    const forSeller = await api(server, `/messages/orders/${affiliateOrderId}`, { token: warehouseStaff.token });
    assert.deepEqual(forSeller.body.chats.map((c: { with: string }) => c.with).sort(), ['CUSTOMER', 'DRIVER', 'RESELLER']);

    // A shop order has no reseller, and no driver until one is assigned.
    const shop = await api(server, `/messages/orders/${shopOrderId}`, { token: shopOwner.token });
    assert.deepEqual(shop.body.chats.map((c: { with: string }) => c.with), ['CUSTOMER']);
    assert.equal((await send(shopOrderId, 'SELLER', 'RESELLER', shopOwner)).status, 400);
    assert.equal((await send(shopOrderId, 'CUSTOMER', 'DRIVER', customer)).status, 400);
  });

  it('keeps chats private to the two sides in them', async () => {
    assert.equal((await send(affiliateOrderId, 'CUSTOMER', 'DRIVER', customer, 'Gate is blue')).status, 201);
    assert.equal((await send(affiliateOrderId, 'SELLER', 'RESELLER', warehouseOwner, 'Restock Friday')).status, 201);

    // The driver sees the customer's message; the customer can't read seller–reseller talk.
    const driverView = await read(affiliateOrderId, 'DRIVER', 'CUSTOMER', driver);
    assert.equal(driverView.status, 200);
    assert.deepEqual(driverView.body.messages.map((m: { body: string; mine: boolean }) => [m.body, m.mine]), [['Gate is blue', false]]);
    assert.equal((await read(affiliateOrderId, 'SELLER', 'RESELLER', customer)).status, 404);
    assert.equal((await read(affiliateOrderId, 'RESELLER', 'SELLER', customer)).status, 404);
    assert.equal((await read(affiliateOrderId, 'CUSTOMER', 'DRIVER', outsider)).status, 404);
    assert.equal((await api(server, `/messages/orders/${affiliateOrderId}`, { token: outsider.token })).status, 404);
    assert.equal((await send(affiliateOrderId, 'DRIVER', 'CUSTOMER', nextDriver)).status, 404);

    // Any of the warehouse's team speaks as the seller.
    const staffView = await read(affiliateOrderId, 'SELLER', 'RESELLER', warehouseStaff);
    assert.deepEqual(staffView.body.messages.map((m: { mine: boolean }) => m.mine), [true]);
    const resellerView = await read(affiliateOrderId, 'RESELLER', 'SELLER', reseller);
    assert.equal(resellerView.body.messages[0].body, 'Restock Friday');
  });

  it('marks messages read when the other side opens the chat, and counts unread', async () => {
    await send(affiliateOrderId, 'DRIVER', 'SELLER', driver, 'At the gate');
    await send(affiliateOrderId, 'DRIVER', 'SELLER', driver, 'Nobody here');
    const before = await api(server, '/messages/unread', { token: warehouseOwner.token });
    assert.equal(before.body.count, 2);
    const inbox = await api(server, '/messages/inbox', { token: warehouseOwner.token });
    const thread = inbox.body.items.find((t: { with: string }) => t.with === 'DRIVER');
    assert.equal(thread.unread, 2);
    assert.equal(thread.lastMessage.body, 'Nobody here');

    await read(affiliateOrderId, 'SELLER', 'DRIVER', warehouseStaff);
    assert.equal((await api(server, '/messages/unread', { token: warehouseOwner.token })).body.count, 0);
    const driverView = await read(affiliateOrderId, 'DRIVER', 'SELLER', driver);
    assert.ok(driverView.body.messages.every((m: { readAt: string | null }) => m.readAt));
  });

  it('tells the other side live', async () => {
    const socket = await openSocket(server, reseller.token);
    const event = nextEvent(socket, ['ORDER_MESSAGE']);
    await send(affiliateOrderId, 'CUSTOMER', 'RESELLER', customer, 'Is it the blue one?');
    const { payload } = await event;
    assert.equal(payload.orderId, affiliateOrderId);
    assert.equal(payload.from, 'CUSTOMER');
  });

  it('starts a fresh chat with a new driver; the old one can read, not send', async () => {
    await prisma.order.update({ where: { id: affiliateOrderId }, data: { driverId: nextDriver.id } });
    const fresh = await read(affiliateOrderId, 'CUSTOMER', 'DRIVER', customer);
    assert.deepEqual(fresh.body.messages, []);
    assert.equal((await send(affiliateOrderId, 'CUSTOMER', 'DRIVER', customer, 'New driver?')).status, 201);
    assert.equal((await read(affiliateOrderId, 'DRIVER', 'CUSTOMER', nextDriver)).body.messages.length, 1);

    const old = await read(affiliateOrderId, 'DRIVER', 'CUSTOMER', driver);
    assert.equal(old.status, 200);
    assert.deepEqual(old.body.messages.map((m: { body: string }) => m.body), ['Gate is blue']);
    assert.equal(old.body.canSend, false);
    assert.equal((await send(affiliateOrderId, 'DRIVER', 'CUSTOMER', driver)).status, 409);
    // The customer can still look back at the old driver's chat.
    const back = await read(affiliateOrderId, 'CUSTOMER', 'DRIVER', customer, `?driver=${driver.id}`);
    assert.deepEqual(back.body.messages.map((m: { body: string }) => m.body), ['Gate is blue']);
    await prisma.order.update({ where: { id: affiliateOrderId }, data: { driverId: driver.id } });
  });

  it('opens once paid, and closes for sending 7 days after the order ends', async () => {
    const unpaid = await send(unpaidOrderId, 'CUSTOMER', 'SELLER', customer);
    assert.equal(unpaid.status, 409);
    assert.match(unpaid.body.error, /once the order is paid/);
    const old = await send(oldOrderId, 'CUSTOMER', 'SELLER', customer);
    assert.equal(old.status, 409);
    assert.match(old.body.error, /closed 7 days/);
    assert.equal((await read(oldOrderId, 'CUSTOMER', 'SELLER', customer)).status, 200);
  });

  it('rejects empty and over-long messages', async () => {
    assert.equal((await send(shopOrderId, 'CUSTOMER', 'SELLER', customer, '   ')).status, 400);
    assert.equal((await send(shopOrderId, 'CUSTOMER', 'SELLER', customer, 'x'.repeat(2001))).status, 400);
    assert.equal((await send(shopOrderId, 'CUSTOMER', 'CUSTOMER', customer)).status, 400);
  });
});
