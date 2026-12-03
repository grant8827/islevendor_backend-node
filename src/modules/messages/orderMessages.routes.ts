import { Router } from 'express';
import { z } from 'zod';
import { Prisma, type OrderChatSide } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { getSocketServer } from '../../lib/socket.js';
import { userRoom } from '../../lib/sessions.js';

// Private two-person chats about an order. Everyone on an order can talk to
// everyone else on it, one pair at a time: customer, driver, seller (the
// shop, or the warehouse and its team) and reseller. Nobody reads a chat
// they aren't in. Chats open once the order is paid, and close for sending
// 7 days after it's delivered, returned, refunded or cancelled; the history
// stays readable. No phone numbers or emails are ever shown.
export const orderMessagesRouter = Router();
orderMessagesRouter.use(requireAuth);

export const SIDES: OrderChatSide[] = ['CUSTOMER', 'DRIVER', 'SELLER', 'RESELLER'];
export const CHAT_OPEN_DAYS = 7;
const MAX_BODY = 2000;

export const pairKey = (a: OrderChatSide, b: OrderChatSide) => [a, b].sort((x, y) => SIDES.indexOf(x) - SIDES.indexOf(y)).join(':');
const otherIn = (key: string, side: OrderChatSide) => {
  const [a, b] = key.split(':') as OrderChatSide[];
  return a === side ? b : a;
};

const ORDER_PARTIES = {
  customer: { select: { fullName: true } },
  driver: { select: { fullName: true } },
  shop: { select: { userId: true, shopName: true } },
  warehouse: { select: { userId: true, name: true, members: { select: { userId: true } } } },
  resellerStore: { select: { userId: true, storeName: true } },
  refund: { select: { createdAt: true } },
} satisfies Prisma.OrderInclude;
type ChatOrder = Prisma.OrderGetPayload<{ include: typeof ORDER_PARTIES }>;

const firstName = (full: string | null | undefined) => (full ?? '').trim().split(/\s+/)[0] || 'Someone';

/** The sides this order has: a driver once one is assigned, a reseller only on a reseller's own store. */
export function sidesOnOrder(order: ChatOrder): OrderChatSide[] {
  const sides: OrderChatSide[] = ['CUSTOMER', 'SELLER'];
  if (order.driverId) sides.push('DRIVER');
  if (order.resellerStore?.userId) sides.push('RESELLER');
  return sides;
}

function sellerUserIds(order: ChatOrder): string[] {
  if (order.shop) return [order.shop.userId];
  if (order.warehouse) return [order.warehouse.userId, ...order.warehouse.members.map((m) => m.userId)];
  return [];
}

/** The sides `userId` holds on this order right now (a driver only while assigned). */
export function mySides(order: ChatOrder, userId: string): OrderChatSide[] {
  const sides: OrderChatSide[] = [];
  if (order.customerId === userId) sides.push('CUSTOMER');
  if (order.driverId === userId) sides.push('DRIVER');
  if (sellerUserIds(order).includes(userId)) sides.push('SELLER');
  if (order.resellerStore?.userId === userId) sides.push('RESELLER');
  return sides;
}

/** When the order finished, if it has: delivered, returned, refunded or cancelled. */
function endedAt(order: ChatOrder): Date | null {
  switch (order.status) {
    case 'DELIVERED':
      return order.deliveredAt ?? order.createdAt;
    case 'RETURNED':
      return order.returnedAt ?? order.createdAt;
    case 'REFUNDED':
      return order.refund?.createdAt ?? order.createdAt;
    case 'CANCELLED':
      return order.createdAt;
    default:
      return null;
  }
}

export function chatWindow(order: ChatOrder, now = new Date()) {
  if (order.status === 'AWAITING_PAYMENT') return { open: false, closesAt: null, reason: 'Messages open once the order is paid.' };
  const ended = endedAt(order);
  const closesAt = ended ? new Date(ended.getTime() + CHAT_OPEN_DAYS * 86_400_000) : null;
  if (closesAt && closesAt <= now) return { open: false, closesAt, reason: `This chat closed ${CHAT_OPEN_DAYS} days after the order finished.` };
  return { open: true, closesAt, reason: null };
}

async function loadOrder(orderId: string): Promise<ChatOrder> {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new HttpError(404, 'Order not found');
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: ORDER_PARTIES });
  if (!order) throw new HttpError(404, 'Order not found');
  return order;
}

/** What one side is called in a chat. Drivers and customers by first name only. */
async function nameOf(order: ChatOrder, side: OrderChatSide, driverUserId: string | null): Promise<string> {
  switch (side) {
    case 'CUSTOMER':
      return firstName(order.customer.fullName);
    case 'DRIVER': {
      if (driverUserId && driverUserId !== order.driverId) {
        const past = await prisma.user.findUnique({ where: { id: driverUserId }, select: { fullName: true } });
        return firstName(past?.fullName);
      }
      return firstName(order.driver?.fullName);
    }
    case 'SELLER':
      return order.shop?.shopName ?? order.warehouse?.name ?? 'Seller';
    case 'RESELLER':
      return order.resellerStore?.storeName ?? 'Reseller';
  }
}

const SIDE_LABEL: Record<OrderChatSide, string> = { CUSTOMER: 'Customer', DRIVER: 'Driver', SELLER: 'Seller', RESELLER: 'Reseller' };

/**
 * Works out the chat `userId` is asking for, as `as` with `withSide`, and
 * whether they may read it and send in it. A driver who's been taken off the
 * order can still read their own old chats (pass `driver`), not send.
 */
async function resolveChat(order: ChatOrder, userId: string, as: OrderChatSide, withSide: OrderChatSide, driverParam?: string) {
  if (as === withSide) throw new HttpError(400, 'Pick someone else to message');
  const involvesDriver = as === 'DRIVER' || withSide === 'DRIVER';
  let driverUserId: string | null = null;
  let current = true;

  if (as === 'DRIVER') {
    // Only ever your own chats as a driver.
    driverUserId = userId;
    if (order.driverId !== userId) {
      const had = await prisma.orderMessage.count({ where: { orderId: order.id, driverUserId: userId } });
      if (!had) throw new HttpError(404, 'Order not found');
      current = false;
    }
  } else {
    if (!mySides(order, userId).includes(as)) throw new HttpError(404, 'Order not found');
    if (involvesDriver) {
      driverUserId = driverParam ?? order.driverId;
      if (!driverUserId) throw new HttpError(400, 'No driver has this order yet');
      if (driverUserId !== order.driverId) {
        const had = await prisma.orderMessage.count({ where: { orderId: order.id, driverUserId } });
        if (!had) throw new HttpError(404, 'Chat not found');
        current = false;
      }
    }
  }

  // The driver side was settled above; any other side must be on the order.
  if (withSide !== 'DRIVER' && !sidesOnOrder(order).includes(withSide)) {
    throw new HttpError(400, withSide === 'RESELLER' ? 'This order wasn’t sold by a reseller' : `There’s no ${SIDE_LABEL[withSide].toLowerCase()} on this order`);
  }

  const window = chatWindow(order);
  const canSend = window.open && current;
  const reason = !current ? 'This order has moved to another driver.' : window.reason;
  return { key: pairKey(as, withSide), driverUserId: involvesDriver ? driverUserId : null, canSend, reason, closesAt: window.closesAt };
}

const threadWhere = (orderId: string, key: string, driverUserId: string | null): Prisma.OrderMessageWhereInput => ({
  orderId,
  pairKey: key,
  ...(driverUserId ? { driverUserId } : {}),
});

/** Every user on `side` of this chat, for live alerts. */
function usersOn(order: ChatOrder, side: OrderChatSide, driverUserId: string | null): string[] {
  switch (side) {
    case 'CUSTOMER':
      return [order.customerId];
    case 'DRIVER':
      return driverUserId ? [driverUserId] : [];
    case 'SELLER':
      return sellerUserIds(order);
    case 'RESELLER':
      return order.resellerStore?.userId ? [order.resellerStore.userId] : [];
  }
}

function notify(userIds: string[], payload: Record<string, unknown>) {
  try {
    const io = getSocketServer();
    for (const id of new Set(userIds)) io.to(userRoom(id)).emit('ORDER_MESSAGE', payload);
  } catch {
    // No socket server (a script or test): the message is saved either way.
  }
}

const sideParam = z.enum(['CUSTOMER', 'DRIVER', 'SELLER', 'RESELLER']);
const uuid = z.string().uuid();

// GET /api/messages/orders/:orderId — who I can message about this order.
orderMessagesRouter.get('/orders/:orderId', async (req, res, next) => {
  try {
    const userId = req.user!.sub;
    const order = await loadOrder(req.params.orderId);
    const mine = mySides(order, userId);
    if (!mine.length) throw new HttpError(404, 'Order not found');
    const window = chatWindow(order);

    const chats = [];
    for (const as of mine) {
      for (const withSide of sidesOnOrder(order)) {
        if (withSide === as) continue;
        const driverUserId = as === 'DRIVER' ? userId : withSide === 'DRIVER' ? order.driverId : null;
        const key = pairKey(as, withSide);
        const where = threadWhere(order.id, key, driverUserId);
        const [last, unread] = await Promise.all([
          prisma.orderMessage.findFirst({ where, orderBy: { createdAt: 'desc' } }),
          prisma.orderMessage.count({ where: { ...where, toSide: as, readAt: null } }),
        ]);
        chats.push({
          as,
          with: withSide,
          withLabel: SIDE_LABEL[withSide],
          withName: await nameOf(order, withSide, driverUserId),
          unread,
          lastMessage: last ? { body: last.body, at: last.createdAt, mine: last.fromSide === as } : null,
          canSend: window.open,
        });
      }
    }
    res.json({ orderId: order.id, shipmentNumber: order.shipmentNumber, status: order.status, open: window.open, closesAt: window.closesAt, reason: window.reason, chats });
  } catch (err) {
    next(err);
  }
});

// GET /api/messages/orders/:orderId/:as/:with — the chat; marks what I received as read.
orderMessagesRouter.get('/orders/:orderId/:as/:with', async (req, res, next) => {
  try {
    const userId = req.user!.sub;
    const as = sideParam.parse(req.params.as);
    const withSide = sideParam.parse(req.params.with);
    const driverParam = req.query.driver ? uuid.parse(req.query.driver) : undefined;
    const order = await loadOrder(req.params.orderId);
    const chat = await resolveChat(order, userId, as, withSide, driverParam);
    const where = threadWhere(order.id, chat.key, chat.driverUserId);

    const messages = await prisma.orderMessage.findMany({ where, orderBy: { createdAt: 'asc' }, take: 500 });
    const unreadIds = messages.filter((m) => m.toSide === as && !m.readAt).map((m) => m.id);
    if (unreadIds.length) {
      await prisma.orderMessage.updateMany({ where: { id: { in: unreadIds } }, data: { readAt: new Date() } });
      notify(usersOn(order, withSide, chat.driverUserId), { orderId: order.id, pairKey: chat.key, read: true });
    }

    res.json({
      orderId: order.id,
      shipmentNumber: order.shipmentNumber,
      as,
      with: withSide,
      withLabel: SIDE_LABEL[withSide],
      withName: await nameOf(order, withSide, chat.driverUserId),
      driverUserId: chat.driverUserId,
      canSend: chat.canSend,
      reason: chat.reason,
      closesAt: chat.closesAt,
      messages: messages.map((m) => ({ id: m.id, mine: m.fromSide === as, body: m.body, createdAt: m.createdAt, readAt: m.readAt })),
    });
  } catch (err) {
    next(err);
  }
});

const sendSchema = z.object({ body: z.string().trim().min(1, 'Type a message').max(MAX_BODY, `Keep it under ${MAX_BODY} characters`) });

// POST /api/messages/orders/:orderId/:as/:with — send one message.
orderMessagesRouter.post('/orders/:orderId/:as/:with', async (req, res, next) => {
  try {
    const userId = req.user!.sub;
    const as = sideParam.parse(req.params.as);
    const withSide = sideParam.parse(req.params.with);
    const { body } = sendSchema.parse(req.body);
    const order = await loadOrder(req.params.orderId);
    const chat = await resolveChat(order, userId, as, withSide);
    if (!chat.canSend) throw new HttpError(409, chat.reason ?? 'This chat is closed');

    const message = await prisma.orderMessage.create({
      data: { orderId: order.id, fromSide: as, toSide: withSide, pairKey: chat.key, driverUserId: chat.driverUserId, senderUserId: userId, body },
    });
    notify(usersOn(order, withSide, chat.driverUserId), { orderId: order.id, pairKey: chat.key, from: as });
    res.status(201).json({ id: message.id, mine: true, body: message.body, createdAt: message.createdAt, readAt: null });
  } catch (err) {
    next(err);
  }
});

/** Every order message `userId` can see, newest first, with the side they hold in its chat. */
async function myMessages(userId: string, extra: Prisma.OrderMessageWhereInput = {}, take = 1000) {
  const messages = await prisma.orderMessage.findMany({
    where: {
      ...extra,
      OR: [
        { driverUserId: userId },
        {
          order: {
            OR: [
              { customerId: userId },
              { shop: { userId } },
              { warehouse: { userId } },
              { warehouse: { members: { some: { userId } } } },
              { resellerStore: { userId } },
            ],
          },
        },
      ],
    },
    include: { order: { include: ORDER_PARTIES } },
    orderBy: { createdAt: 'desc' },
    take,
  });

  const out: { message: (typeof messages)[number]; as: OrderChatSide }[] = [];
  for (const m of messages) {
    const [a, b] = m.pairKey.split(':') as OrderChatSide[];
    // As a driver, only the chats you were the driver in.
    const held: OrderChatSide[] = mySides(m.order, userId).filter((s) => s !== 'DRIVER');
    if (m.driverUserId === userId) held.push('DRIVER');
    const as = [a, b].find((s) => held.includes(s));
    if (as) out.push({ message: m, as });
  }
  return out;
}

// GET /api/messages/inbox — my chats across all orders, latest first.
orderMessagesRouter.get('/inbox', async (req, res, next) => {
  try {
    const userId = req.user!.sub;
    const rows = await myMessages(userId);
    const threads = new Map<string, { as: OrderChatSide; latest: (typeof rows)[number]['message']; unread: number }>();
    for (const { message, as } of rows) {
      const id = `${message.orderId}|${message.pairKey}|${message.driverUserId ?? ''}|${as}`;
      const t = threads.get(id);
      const unread = message.toSide === as && !message.readAt ? 1 : 0;
      if (t) t.unread += unread;
      else threads.set(id, { as, latest: message, unread });
    }

    const items = [];
    for (const { as, latest, unread } of [...threads.values()].slice(0, 100)) {
      const withSide = otherIn(latest.pairKey, as);
      const order = latest.order;
      const current = !latest.driverUserId || latest.driverUserId === order.driverId;
      items.push({
        orderId: order.id,
        shipmentNumber: order.shipmentNumber,
        as,
        with: withSide,
        withLabel: SIDE_LABEL[withSide],
        withName: await nameOf(order, withSide, latest.driverUserId),
        driverUserId: latest.driverUserId,
        unread,
        lastMessage: { body: latest.body, at: latest.createdAt, mine: latest.fromSide === as },
        canSend: chatWindow(order).open && current,
      });
    }
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

// GET /api/messages/unread — how many messages are waiting for me.
orderMessagesRouter.get('/unread', async (req, res, next) => {
  try {
    const userId = req.user!.sub;
    const rows = await myMessages(userId, { readAt: null });
    res.json({ count: rows.filter(({ message, as }) => message.toSide === as).length });
  } catch (err) {
    next(err);
  }
});
