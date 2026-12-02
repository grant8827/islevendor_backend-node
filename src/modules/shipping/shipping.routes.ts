import { Router } from 'express';
import { z } from 'zod';
import { Decimal } from 'decimal.js';
import { UserRole } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { assertWarehouseAccess } from '../../lib/warehouseAccess.js';
import { getIsleDashPricing } from '../../lib/platformSettings.js';
import { breakdownToJson, isleDashQuote, sellerPin, splitIsleDashFee, type MapPin } from '../../lib/isleDashPricing.js';
import { perItemFees, shippingTotal } from '../../lib/deliveryOptions.js';
import { PARISHES, PARISH_COORDS, canonicalParish, type Parish } from '../../lib/parishes.js';
import { lineTraits, productShippingSchema, unitWeight } from '../../lib/productShipping.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { sendCsv, vendorReportCsv, vendorReportQuerySchema, vendorShippingReport } from '../../lib/shippingReports.js';
import {
  describeFreeShipping,
  freeShippingBlocker,
  freeShippingLive,
  freeShippingPolicyJson,
  freeShippingRulesSchema,
  freeShippingRulesToJson,
  fundDelivery,
  type FreeShippingRules,
} from '../../lib/freeShipping.js';

export const shippingRouter = Router();

const previewSchema = productShippingSchema.extend({
  // The business the product ships from; its map pin is the start point.
  from: z.object({ kind: z.enum(['shop', 'warehouse']), id: z.string().uuid() }),
  // A sample destination: the parish's centre.
  destinationParish: z.enum(PARISHES),
  quantity: z.number().int().min(1).max(1000).default(1),
  // The customer's price for one unit, to warn when shipping costs more.
  priceJmd: z.number().positive().optional(),
  // Preview it as a free-shipping product: what the business would pay.
  offersFreeShipping: z.boolean().optional(),
});

type Business = { kind: 'shop' | 'warehouse'; id: string };

/** A shop its owner runs, or a warehouse the user works at (`adminOnly`: owner or admin). */
export async function loadBusiness(from: Business, user: NonNullable<Express.Request['user']>, { adminOnly = false } = {}) {
  if (from.kind === 'warehouse') return (await assertWarehouseAccess(from.id, user, { adminOnly })).warehouse;
  const shop = await prisma.shop.findUnique({ where: { id: from.id } });
  if (!shop) throw new HttpError(404, 'Shop not found');
  if (shop.userId !== user.sub && user.role !== UserRole.ADMIN) throw new HttpError(403, 'You do not own this shop');
  return shop;
}

async function origin(from: Business, user: NonNullable<Express.Request['user']>): Promise<{ pin: MapPin | null; parish: Parish | null; rules: FreeShippingRules }> {
  const business = await loadBusiness(from, user);
  return { pin: sellerPin(business), parish: canonicalParish(business.parish), rules: business };
}

const lb = (d: Decimal) => d.toDecimalPlaces(2).toString();

// What IsleDash would charge to ship a product, from the Add/Edit Item
// form, before it's saved: its weights, the distance to a sample parish,
// the fee, and how that fee is shared. An estimate — checkout prices the
// real address.
shippingRouter.post('/preview', requireAuth, async (req, res, next) => {
  try {
    const input = previewSchema.parse(req.body);
    const pricing = await getIsleDashPricing();
    const { pin: from, parish: fromParish, rules } = await origin(input.from, req.user!);
    const centre = PARISH_COORDS[input.destinationParish];
    const to = { latitude: centre.lat, longitude: centre.lng };

    const weights = unitWeight(input, pricing);
    const totalLb = weights.chargeableLb.times(input.quantity);
    const quote = isleDashQuote(pricing, from, to, totalLb, { fromParish, toParish: input.destinationParish }, lineTraits(input, pricing));

    const warnings: string[] = [];
    if (!input.weightLb) warnings.push('Add the product weight — without it IsleDash prices this item as weighing nothing.');
    if (input.packagingWeightLb === null || input.packagingWeightLb === undefined) warnings.push("Add the packaging weight (box, padding, wrap) so the delivery isn't under-priced.");
    if (!weights.volumetricLb) warnings.push('Add the package length, width and height.');
    if (weights.volumetricLb && weights.volumetricLb.greaterThan(weights.actualLb.times(2)) && weights.volumetricLb.greaterThan(5)) {
      warnings.push(`The package is large for its weight (volumetric ${lb(weights.volumetricLb)} lb vs ${lb(weights.actualLb)} lb actual) — a smaller box may ship for less.`);
    }
    if (!from) warnings.push('Your business has no map pin yet, so this uses the standard fee. Place your pin in the Shipping tab.');

    if (!quote.available) {
      warnings.push(quote.reason);
      res.json({ ...weightsJson(weights, totalLb, pricing.volumetricEnabled), available: false, distanceKm: quote.distanceKm?.toFixed(1) ?? null, warnings });
      return;
    }

    const feeJmd = shippingTotal(quote.rate, input.quantity);
    const split = splitIsleDashFee(pricing, feeJmd);
    const proceeds = input.priceJmd ? new Decimal(input.priceJmd).times(input.quantity) : null;
    if (proceeds && feeJmd.greaterThan(proceeds)) {
      warnings.push('Delivery costs more than the product itself.');
    }

    // As a free-shipping product: whether this delivery would qualify under
    // the business's rules, and what it would pay out of its earnings.
    let freeShipping = null;
    if (input.offersFreeShipping) {
      const reason = freeShippingBlocker(rules, {
        method: 'ISLEDASH',
        toParish: input.destinationParish,
        distanceKm: quote.distanceKm,
        // Without a price, the minimum-order rule can't be judged; let it pass.
        goodsJmd: proceeds ?? new Decimal(Number.MAX_SAFE_INTEGER),
        weightLb: totalLb,
      });
      const funding = reason ? null : fundDelivery(feeJmd, new Decimal(0), rules.freeShippingMaxFundedJmd);
      const net = proceeds && funding ? proceeds.minus(funding.vendorJmd) : null;
      if (reason) warnings.push(`Free shipping wouldn't apply to this delivery: ${reason}.`);
      if (net?.isNegative()) {
        warnings.push(
          `Your earnings on this sale wouldn't cover the free delivery, so customers couldn't check out with it. Raise the price, cap what you pay per delivery, or limit free shipping by distance or parish.`,
        );
      }
      freeShipping = {
        applies: funding !== null,
        reason,
        customerPaysJmd: (funding?.customerJmd ?? feeJmd).toFixed(2),
        sellerPaysJmd: (funding?.vendorJmd ?? new Decimal(0)).toFixed(2),
        capped: funding?.capped ?? false,
        proceedsJmd: proceeds?.toFixed(2) ?? null,
        netJmd: net?.toFixed(2) ?? null,
      };
    }

    res.json({
      ...weightsJson(weights, totalLb, pricing.volumetricEnabled),
      available: true,
      distanceKm: quote.distanceKm?.toFixed(1) ?? null,
      usedFallbackFee: quote.distanceKm === null,
      feeJmd: feeJmd.toFixed(2),
      firstItemFeeJmd: perItemFees(quote.rate, 1)[0].toFixed(2),
      weightFeeJmd: quote.weightFeeJmd.toFixed(2),
      breakdown: breakdownToJson(quote.breakdown),
      driverJmd: split.driverJmd.toFixed(2),
      platformJmd: split.platformJmd.toFixed(2),
      freeShipping,
      warnings,
    });
  } catch (err) {
    next(err);
  }
});

function weightsJson(w: ReturnType<typeof unitWeight>, totalLb: Decimal, volumetricEnabled: boolean) {
  return {
    actualLb: lb(w.actualLb),
    volumetricLb: w.volumetricLb ? lb(w.volumetricLb) : null,
    chargeableLb: lb(w.chargeableLb),
    totalChargeableLb: lb(totalLb),
    volumetricEnabled,
  };
}

// ── Free shipping (lib/freeShipping.ts) ─────────────────────────────────────

// The wording a business agrees to when it offers free shipping on a product.
shippingRouter.get('/free-shipping/policy', requireAuth, (_req, res) => {
  res.json(freeShippingPolicyJson());
});

const businessParams = z.object({ kind: z.enum(['shop', 'warehouse']), id: z.string().uuid() });

/** A business's free-shipping rules, how they read to customers, and recent checkouts its free shipping couldn't cover. */
async function freeShippingView(business: { id: string } & FreeShippingRules, kind: 'shop' | 'warehouse') {
  const [products, blocked] = await Promise.all([
    kind === 'shop'
      ? prisma.shopProduct.count({ where: { shopId: business.id, offersFreeShipping: true } })
      : prisma.masterProduct.count({ where: { warehouseId: business.id, offersFreeShipping: true } }),
    prisma.auditEvent.findMany({
      where: { action: 'free_shipping.checkout_blocked', targetType: kind, targetId: business.id, createdAt: { gte: new Date(Date.now() - 30 * 24 * 3600 * 1000) } },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { createdAt: true, metadata: true },
    }),
  ]);
  return {
    rules: freeShippingRulesToJson(business),
    offersIsleDash: business.offersIsleDash,
    offersSellerDelivery: business.offersSellerDelivery,
    live: freeShippingLive(business),
    terms: describeFreeShipping(business),
    freeShippingProducts: products,
    blockedCheckouts: blocked,
  };
}

shippingRouter.get('/free-shipping/:kind/:id', requireAuth, async (req, res, next) => {
  try {
    const { kind, id } = businessParams.parse(req.params);
    res.json(await freeShippingView(await loadBusiness({ kind, id }, req.user!), kind));
  } catch (err) {
    next(err);
  }
});

// Which deliveries the business's free-shipping products ship free on.
// Commits its money, so for a warehouse: owner and admins only.
shippingRouter.put('/free-shipping/:kind/:id', requireAuth, async (req, res, next) => {
  try {
    const { kind, id } = businessParams.parse(req.params);
    const input = freeShippingRulesSchema.parse(req.body);
    const business = await loadBusiness({ kind, id }, req.user!, { adminOnly: true });
    const updated = kind === 'shop' ? await prisma.shop.update({ where: { id }, data: input }) : await prisma.warehouse.update({ where: { id }, data: input });
    await recordAuditEvent(req, {
      action: 'free_shipping.rules_changed',
      targetType: kind,
      targetId: id,
      metadata: { before: freeShippingRulesToJson(business), after: freeShippingRulesToJson(updated) },
    });
    res.json(await freeShippingView(updated, kind));
  } catch (err) {
    next(err);
  }
});

// A business's own shipping report (lib/shippingReports.ts): what delivery
// cost it, by order and by product. Money, so for a warehouse: owner and
// admins only. ?format=csv exports the orders.
shippingRouter.get('/reports/:kind/:id', requireAuth, async (req, res, next) => {
  try {
    const { kind, id } = businessParams.parse(req.params);
    const q = vendorReportQuerySchema.parse(req.query);
    await loadBusiness({ kind, id }, req.user!, { adminOnly: true });
    const report = await vendorShippingReport({ kind, id }, q);
    if (q.format === 'csv') return sendCsv(res, `shipping-${kind}`, report.range, vendorReportCsv(report));
    res.json(report);
  } catch (err) {
    next(err);
  }
});
