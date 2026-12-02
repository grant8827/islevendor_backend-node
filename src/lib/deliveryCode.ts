import crypto from 'node:crypto';
import type { Order, Prisma, PrismaClient } from '@prisma/client';
import { env } from '../env.js';
import { prisma } from './prisma.js';
import { getSocketServer } from './socket.js';
import { userRoom } from './sessions.js';
import { sendSms } from './sms.js';

// The customer's delivery code: six digits, given when the driver collects
// the packages and asked for at the door. Once it's right, the recipient
// signs once for every package (modules/packages, POST complete-delivery).
//
// The code isn't stored. It's worked out from a server secret, the order
// and a version, so the customer's order page can show it again and the
// server can check it without keeping it. Resetting it (an admin, after a
// lock) moves the version on and the old code stops working. Five wrong
// tries lock it, so it can't be guessed at the door.

export const MAX_CODE_ATTEMPTS = 5;
/** At most one resend per this many seconds. */
export const RESEND_INTERVAL_SECONDS = 60;

type Db = PrismaClient | Prisma.TransactionClient;

const codeKey = () => crypto.createHmac('sha256', env.JWT_SECRET).update('islevendor:delivery-code:v1').digest();

export function deliveryCodeOf(order: Pick<Order, 'id' | 'deliveryCodeVersion'>): string {
  const mac = crypto.createHmac('sha256', codeKey()).update(`${order.id}:${order.deliveryCodeVersion}`).digest();
  return String(mac.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

export function codeMatches(order: Pick<Order, 'id' | 'deliveryCodeVersion'>, given: string): boolean {
  const a = Buffer.from(deliveryCodeOf(order));
  const b = Buffer.from(given.trim());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Gives an order its first delivery code, in the pickup's transaction. */
export async function issueDeliveryCode(db: Db, orderId: string) {
  await db.order.updateMany({ where: { id: orderId, deliveryCodeVersion: 0 }, data: { deliveryCodeVersion: 1, deliveryCodeIssuedAt: new Date() } });
}

/**
 * Tells the customer their code: live on their order page, and by text when
 * texts are set up. Returns whether a text went out. Call after the
 * transaction that issued the code has committed.
 */
export async function sendDeliveryCode(orderId: string): Promise<{ texted: boolean }> {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { customer: { select: { phoneNumber: true } } } });
  if (order.deliveryCodeVersion === 0) return { texted: false };
  const code = deliveryCodeOf(order);
  const what = order.shipmentNumber ? `shipment ${order.shipmentNumber}` : 'your IsleVendor order';
  const { sent } = await sendSms(
    order.customer.phoneNumber,
    order.returnOfOrderId
      ? `IsleVendor: your IsleDash return pickup is booked. Your return code is ${code}. Give it to the driver when they collect the item.`
      : `IsleVendor: your IsleDash driver has ${what}. Your delivery code is ${code}. Give it to the driver only when your packages arrive.`,
  );
  await prisma.order.update({ where: { id: orderId }, data: { deliveryCodeSentAt: new Date() } });
  getSocketServer().to(userRoom(order.customerId)).emit('DELIVERY_CODE_ISSUED', { orderId });
  return { texted: sent };
}

/** What the customer sees about their code, or null when there's none to give. */
export function customerCodeView(order: Pick<Order, 'id' | 'status' | 'deliveryCodeVersion' | 'deliveryCodeLockedAt' | 'deliveryCodeVerifiedAt'>) {
  if (order.deliveryCodeVersion === 0 || order.status !== 'PICKED_UP') return null;
  return {
    code: order.deliveryCodeLockedAt ? null : deliveryCodeOf(order),
    locked: Boolean(order.deliveryCodeLockedAt),
    verified: Boolean(order.deliveryCodeVerifiedAt),
  };
}
