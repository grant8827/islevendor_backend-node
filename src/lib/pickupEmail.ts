import type { Order } from '@prisma/client';
import { corsOrigins, env } from '../env.js';
import { prisma } from './prisma.js';
import { escapeHtml, mailConfigured, sendEmail, type Email } from './mail.js';
import type { PickupPoint } from './logistics.js';

// "A pickup is ready" email to the drivers a job was just offered to — the
// same drivers as the live offer: online, accepted by this business, nearby,
// with a vehicle that fits (lib/driverMatching.ts). Information only: the job
// is taken by logging in to the IsleDash app or website, never from the email.

export interface PickupEmailJob {
  business: string;
  pickup: PickupPoint | null;
  /** "Tue 2 Dec, 2:00–4:00 pm", or null for "now". */
  window: string | null;
  deliveryParish: string | null;
  distanceKm: string | null;
  weightLb: string | null;
  packages: number;
  isExpress: boolean;
  isReturnTrip: boolean;
  driverFeeJmd: string | null;
}

export const driverSite = () => `${(env.PUBLIC_WEB_URL ?? corsOrigins[0]).replace(/\/$/, '')}/isledash`;

const jmd = (v: string) => `J$${Number(v).toLocaleString('en-JM', { maximumFractionDigits: 2 })}`;

const HOW_TO = 'To take this job, log in to the IsleDash app or website. You can’t accept it from this email. The first driver to accept gets it.';
const WHY = 'You got this email because you’re online and deliver for this business. Go offline in IsleDash to stop getting jobs.';

export function buildPickupEmail(job: PickupEmailJob, driverName: string): Omit<Email, 'to'> {
  const where = job.pickup ? [job.pickup.name, job.pickup.address, job.pickup.parish].filter(Boolean).join(', ') : job.business;
  const rows: [string, string][] = [
    ['From', job.business],
    ['Pickup at', where],
    ['When', job.window ?? 'Ready now'],
  ];
  if (job.pickup?.instructions) rows.push(['Pickup notes', job.pickup.instructions]);
  if (job.deliveryParish) rows.push(['Delivering to', job.deliveryParish]);
  if (job.distanceKm) rows.push(['Distance', `${Number(job.distanceKm).toFixed(1)} km`]);
  if (job.weightLb) rows.push(['Weight', `${Number(job.weightLb).toFixed(1)} lb`]);
  if (job.packages > 0) rows.push(['Packages', String(job.packages)]);
  if (job.driverFeeJmd) rows.push(['You earn', jmd(job.driverFeeJmd)]);

  const kind = job.isReturnTrip ? 'return pickup' : 'pickup';
  const express = job.isExpress ? 'express ' : '';
  const subject = `${job.isExpress ? 'Express ' : ''}IsleDash ${kind} from ${job.business}${job.driverFeeJmd ? ` — ${jmd(job.driverFeeJmd)}` : ''}`;
  const link = driverSite();

  const text = [`Hi ${driverName},`, '', `A new ${express}${kind} is available.`, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', HOW_TO, `Log in: ${link}`, '', WHY].join('\n');

  const e = escapeHtml;
  const tableRows = rows
    .map(([k, v]) => `<tr><td style="padding:6px 12px 6px 0;color:#64748b;white-space:nowrap;vertical-align:top">${e(k)}</td><td style="padding:6px 0;font-weight:bold">${e(v)}</td></tr>`)
    .join('');
  const html = [
    '<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a">',
    '<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:24px">',
    `<p style="margin:0 0 4px;font-size:12px;font-weight:bold;color:#6bbf2a;letter-spacing:1px">ISLEDASH${job.isExpress ? ' · EXPRESS' : ''}</p>`,
    `<h1 style="margin:0 0 16px;font-size:20px;color:#0b2540">A new ${e(express + kind)} is available</h1>`,
    `<p style="margin:0 0 16px;font-size:14px">Hi ${e(driverName)},</p>`,
    `<table style="width:100%;border-collapse:collapse;font-size:14px">${tableRows}</table>`,
    `<p style="margin:20px 0 16px;font-size:14px">${e(HOW_TO)}</p>`,
    `<a href="${e(link)}" style="display:inline-block;background:#6bbf2a;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:12px 20px;border-radius:8px">Log in to IsleDash</a>`,
    `<p style="margin:24px 0 0;font-size:12px;color:#64748b">${e(WHY)}</p>`,
    '</div></body></html>',
  ].join('');

  return { subject, text, html };
}

/** Emails each driver about the job. Never throws; returns how many went out. */
export async function emailPickupToDrivers(order: Order, driverIds: string[], pickup: PickupPoint | null, window: string | null): Promise<number> {
  if (!mailConfigured() || driverIds.length === 0) return 0;
  try {
    const [drivers, seller, packages] = await Promise.all([
      prisma.user.findMany({ where: { id: { in: driverIds } }, select: { email: true, fullName: true } }),
      order.shopId
        ? prisma.shop.findUnique({ where: { id: order.shopId }, select: { shopName: true } }).then((s) => s?.shopName)
        : prisma.warehouse.findUnique({ where: { id: order.warehouseId! }, select: { name: true } }).then((w) => w?.name),
      prisma.orderPackage.count({ where: { orderId: order.id, status: { not: 'CANCELLED' } } }),
    ]);
    const job: PickupEmailJob = {
      business: seller ?? 'An IsleVendor business',
      pickup,
      window,
      deliveryParish: order.returnOfOrderId ? null : order.deliveryParish,
      distanceKm: order.deliveryDistanceKm?.toString() ?? null,
      weightLb: order.deliveryWeightLb?.toString() ?? null,
      packages,
      isExpress: order.isExpress,
      isReturnTrip: Boolean(order.returnOfOrderId),
      driverFeeJmd: order.driverFeeJmd?.toString() ?? null,
    };
    const results = await Promise.all(
      drivers.filter((d) => d.email).map((d) => sendEmail({ to: d.email, ...buildPickupEmail(job, d.fullName.split(' ')[0] || 'there') })),
    );
    return results.filter((r) => r.sent).length;
  } catch (err) {
    console.error('[mail] Pickup email failed:', (err as Error).message);
    return 0;
  }
}
