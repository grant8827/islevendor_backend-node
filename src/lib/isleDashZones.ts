import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from './prisma.js';
import { PARISHES, canonicalParish, type Parish } from './parishes.js';
import { zoneRateKey, type IsleDashZones } from './isleDashPricing.js';

// IsleDash's parish zones (Admin → Settings → Shipping → Parishes): which
// parishes are rural (a surcharge) or not served, and fixed fees between
// two parishes. See lib/isleDashPricing.ts for how they price a delivery.

type Db = PrismaClient | Prisma.TransactionClient;

export async function loadZones(db: Db = prisma): Promise<IsleDashZones> {
  const [parishes, rates] = await Promise.all([db.isleDashParish.findMany(), db.isleDashParishRate.findMany()]);
  const zones: IsleDashZones = { rural: new Set(), unserved: new Set(), rates: new Map() };
  for (const p of parishes) {
    const parish = canonicalParish(p.parish);
    if (!parish) continue;
    if (p.isRural) zones.rural.add(parish);
    if (!p.isleDashAvailable) zones.unserved.add(parish);
  }
  for (const r of rates) {
    const a = canonicalParish(r.parishA);
    const b = canonicalParish(r.parishB);
    if (a && b) zones.rates.set(zoneRateKey(a, b), new Decimal(r.feeJmd.toString()));
  }
  return zones;
}

/** The zones as the admin console shows them: every parish, and every fixed fee. */
export function zonesToJson(zones: IsleDashZones) {
  return {
    parishes: PARISHES.map((parish) => ({ parish, isRural: zones.rural.has(parish), isleDashAvailable: !zones.unserved.has(parish) })),
    rates: [...zones.rates.entries()]
      .map(([key, fee]) => {
        const [parishA, parishB] = key.split('|');
        return { parishA, parishB, feeJmd: fee.toFixed(2) };
      })
      .sort((x, y) => x.parishA.localeCompare(y.parishA) || x.parishB.localeCompare(y.parishB)),
  };
}

const parish = z.enum(PARISHES as unknown as [Parish, ...Parish[]]);

export const zonesSchema = z
  .object({
    parishes: z.array(z.object({ parish, isRural: z.boolean(), isleDashAvailable: z.boolean() }).strict()).max(PARISHES.length),
    rates: z.array(z.object({ parishA: parish, parishB: parish, feeJmd: z.number().min(0).max(100_000) }).strict()).max(200),
  })
  .strict()
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.rates.forEach((r, i) => {
      const key = zoneRateKey(r.parishA, r.parishB);
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['rates', i], message: `${r.parishA} ↔ ${r.parishB} is listed twice` });
      seen.add(key);
    });
    if (new Set(v.parishes.map((p) => p.parish)).size !== v.parishes.length) {
      ctx.addIssue({ code: 'custom', path: ['parishes'], message: 'A parish is listed twice' });
    }
  });
export type ZonesInput = z.infer<typeof zonesSchema>;

/** Replaces every parish setting and fixed fee with `input`. */
export async function setZones(input: ZonesInput, db: Prisma.TransactionClient) {
  await db.isleDashParish.deleteMany({});
  // Only parishes that differ from the default (served, not rural) need a row.
  const changed = input.parishes.filter((p) => p.isRural || !p.isleDashAvailable);
  if (changed.length) await db.isleDashParish.createMany({ data: changed });
  await db.isleDashParishRate.deleteMany({});
  if (input.rates.length) {
    await db.isleDashParishRate.createMany({
      data: input.rates.map((r) => {
        const [parishA, parishB] = r.parishA <= r.parishB ? [r.parishA, r.parishB] : [r.parishB, r.parishA];
        return { parishA, parishB, feeJmd: r.feeJmd };
      }),
    });
  }
}
