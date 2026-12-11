import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { loadBusiness } from '../shipping/shipping.routes.js';
import { courierProviderSchema, courierQuote, packagingTemplateSchema, pickupLocationSchema, type Owner } from '../../lib/logistics.js';
import { itemShippers } from '../../lib/itemDelivery.js';

// A business's logistics settings (lib/logistics.ts): pickup locations,
// packaging templates and its own couriers, under /api/logistics/:kind/:id.
// Anyone who works for the business can read them (staff pack and print);
// changing them is for the owner and admins.
export const logisticsRouter = Router();

const businessParams = z.object({ kind: z.enum(['shop', 'warehouse']), id: z.string().uuid() });
type Kind = 'pickup-locations' | 'packaging-templates' | 'couriers';

async function ownerFor(params: unknown, user: NonNullable<Express.Request['user']>, write: boolean): Promise<Owner> {
  const { kind, id } = businessParams.parse(params);
  await loadBusiness({ kind, id }, user, { adminOnly: write });
  return kind === 'shop' ? { shopId: id } : { warehouseId: id };
}
const where = (owner: Owner) => ('shopId' in owner ? { shopId: owner.shopId } : { warehouseId: owner.warehouseId });

// The three lists share one shape: a Prisma delegate, a schema, an order.
const RESOURCES = {
  'pickup-locations': {
    delegate: () => prisma.pickupLocation,
    schema: pickupLocationSchema,
    orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    label: 'pickup location',
    hasDefault: true,
  },
  'packaging-templates': {
    delegate: () => prisma.packagingTemplate,
    schema: packagingTemplateSchema,
    orderBy: [{ name: 'asc' }],
    label: 'packaging template',
    hasDefault: false,
  },
  couriers: {
    delegate: () => prisma.courierProvider,
    schema: courierProviderSchema,
    orderBy: [{ isDefault: 'desc' }, { companyName: 'asc' }],
    label: 'courier',
    hasDefault: true,
  },
} as const;

// Prisma delegates differ per model; the routes below only use the methods
// they share, with the same argument shapes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDelegate = any;
const delegateOf = (kind: Kind): AnyDelegate => RESOURCES[kind].delegate();

/** One default per business: setting one clears the others. */
async function clearDefaults(tx: Prisma.TransactionClient, kind: Kind, owner: Owner, except?: string) {
  if (!RESOURCES[kind].hasDefault) return;
  const d: AnyDelegate = kind === 'pickup-locations' ? tx.pickupLocation : tx.courierProvider;
  await d.updateMany({ where: { ...where(owner), isDefault: true, ...(except && { id: { not: except } }) }, data: { isDefault: false } });
}

for (const kind of Object.keys(RESOURCES) as Kind[]) {
  const r = RESOURCES[kind];

  logisticsRouter.get(`/:kind/:id/${kind}`, requireAuth, async (req, res, next) => {
    try {
      const owner = await ownerFor(req.params, req.user!, false);
      res.json(await delegateOf(kind).findMany({ where: where(owner), orderBy: r.orderBy }));
    } catch (err) {
      next(err);
    }
  });

  logisticsRouter.post(`/:kind/:id/${kind}`, requireAuth, async (req, res, next) => {
    try {
      const owner = await ownerFor(req.params, req.user!, true);
      const input = r.schema.parse(req.body) as Record<string, unknown>;
      if ((await delegateOf(kind).count({ where: where(owner) })) >= 100) throw new HttpError(409, `That’s the limit of 100 for one business`);
      const created = await prisma.$transaction(async (tx) => {
        if (input.isDefault) await clearDefaults(tx, kind, owner);
        const d: AnyDelegate = kind === 'pickup-locations' ? tx.pickupLocation : kind === 'couriers' ? tx.courierProvider : tx.packagingTemplate;
        const row = await d.create({ data: { ...input, ...where(owner) } });
        await recordAuditEvent(req, { action: `logistics.${kind}_created`, targetType: kind, targetId: row.id, metadata: where(owner) }, tx);
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  /** One of the business's rows, checked against `user` (write: owner/admin). */
  async function loadRow(rowId: string, user: NonNullable<Express.Request['user']>, write: boolean) {
    if (!/^[0-9a-f-]{36}$/i.test(rowId)) throw new HttpError(404, 'Not found');
    const row = await delegateOf(kind).findUnique({ where: { id: rowId } });
    if (!row) throw new HttpError(404, `That ${r.label} wasn’t found`);
    const owner: Owner = row.shopId ? { shopId: row.shopId } : { warehouseId: row.warehouseId };
    await loadBusiness(row.shopId ? { kind: 'shop', id: row.shopId } : { kind: 'warehouse', id: row.warehouseId }, user, { adminOnly: write });
    return { row, owner };
  }

  logisticsRouter.put(`/${kind}/:rowId`, requireAuth, async (req, res, next) => {
    try {
      const { row, owner } = await loadRow(String(req.params.rowId), req.user!, true);
      const input = r.schema.parse(req.body) as Record<string, unknown>;
      const updated = await prisma.$transaction(async (tx) => {
        if (input.isDefault) await clearDefaults(tx, kind, owner, row.id);
        const d: AnyDelegate = kind === 'pickup-locations' ? tx.pickupLocation : kind === 'couriers' ? tx.courierProvider : tx.packagingTemplate;
        const u = await d.update({ where: { id: row.id }, data: input });
        await recordAuditEvent(req, { action: `logistics.${kind}_changed`, targetType: kind, targetId: row.id, metadata: where(owner) }, tx);
        return u;
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // Removing one keeps the orders and products that used it; they just
  // lose the link (and fall back to the business's defaults).
  logisticsRouter.delete(`/${kind}/:rowId`, requireAuth, async (req, res, next) => {
    try {
      const { row, owner } = await loadRow(String(req.params.rowId), req.user!, true);
      await prisma.$transaction(async (tx) => {
        const d: AnyDelegate = kind === 'pickup-locations' ? tx.pickupLocation : kind === 'couriers' ? tx.courierProvider : tx.packagingTemplate;
        await d.delete({ where: { id: row.id } });
        await recordAuditEvent(req, { action: `logistics.${kind}_removed`, targetType: kind, targetId: row.id, metadata: where(owner) }, tx);
      });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });
}

const quoteSchema = z.object({
  weightLb: z.number().min(0).max(100_000).nullable().optional(),
  distanceKm: z.number().min(0).max(1_000).nullable().optional(),
  parish: z.string().max(40).nullable().optional(),
  longestSideIn: z.number().min(0).max(1_000).nullable().optional(),
});

// POST /api/logistics/couriers/:rowId/quote — what this courier would charge
// for a job, from its saved rates.
logisticsRouter.post('/couriers/:rowId/quote', requireAuth, async (req, res, next) => {
  try {
    const job = quoteSchema.parse(req.body ?? {});
    const rowId = String(req.params.rowId);
    if (!/^[0-9a-f-]{36}$/i.test(rowId)) throw new HttpError(404, 'Not found');
    const courier = await prisma.courierProvider.findUnique({ where: { id: rowId } });
    if (!courier) throw new HttpError(404, 'That courier wasn’t found');
    await loadBusiness(courier.shopId ? { kind: 'shop', id: courier.shopId } : { kind: 'warehouse', id: courier.warehouseId! }, req.user!);
    res.json(courierQuote(courier, job));
  } catch (err) {
    next(err);
  }
});

// GET /api/logistics/:kind/:id/item-shippers — every way this business can
// ship an item, for the Add/Edit Item form's "How this item can ship" and
// "Free shipping with" (lib/itemDelivery.ts).
logisticsRouter.get('/:kind/:id/item-shippers', requireAuth, async (req, res, next) => {
  try {
    res.json(await itemShippers(await ownerFor(req.params, req.user!, false)));
  } catch (err) {
    next(err);
  }
});
