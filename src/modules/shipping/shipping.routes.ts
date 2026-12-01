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

export const shippingRouter = Router();

const previewSchema = productShippingSchema.extend({
  // The business the product ships from; its map pin is the start point.
  from: z.object({ kind: z.enum(['shop', 'warehouse']), id: z.string().uuid() }),
  // A sample destination: the parish's centre.
  destinationParish: z.enum(PARISHES),
  quantity: z.number().int().min(1).max(1000).default(1),
  // The customer's price for one unit, to warn when shipping costs more.
  priceJmd: z.number().positive().optional(),
});

async function origin(from: z.infer<typeof previewSchema>['from'], user: NonNullable<Express.Request['user']>): Promise<{ pin: MapPin | null; parish: Parish | null }> {
  if (from.kind === 'warehouse') {
    const { warehouse } = await assertWarehouseAccess(from.id, user);
    return { pin: sellerPin(warehouse), parish: canonicalParish(warehouse.parish) };
  }
  const shop = await prisma.shop.findUnique({ where: { id: from.id } });
  if (!shop) throw new HttpError(404, 'Shop not found');
  if (shop.userId !== user.sub && user.role !== UserRole.ADMIN) throw new HttpError(403, 'You do not own this shop');
  return { pin: sellerPin(shop), parish: canonicalParish(shop.parish) };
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
    const { pin: from, parish: fromParish } = await origin(input.from, req.user!);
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
    if (input.priceJmd && feeJmd.greaterThan(new Decimal(input.priceJmd).times(input.quantity))) {
      warnings.push('Delivery costs more than the product itself.');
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
