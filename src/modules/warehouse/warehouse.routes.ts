import { randomUUID } from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { UserRole } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { imageUrlSchema } from '../../lib/validation.js';
import { productShippingSchema } from '../../lib/productShipping.js';
import { assertLocationOf } from '../../lib/logistics.js';
import { FREE_SHIPPING_POLICY_VERSION, freeShippingProductData, productFreeShippingSchema } from '../../lib/freeShipping.js';
import { businessShippers, productDeliveryData, productDeliverySchema } from '../../lib/itemDelivery.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { createWithGeneratedSku } from '../../lib/sku.js';
import { computeAffiliatePricing } from '../../lib/pricing.js';
import { refundOrder } from '../ledger/ledger.service.js';
import { assertWarehouseAccess, type WarehouseAccess } from '../../lib/warehouseAccess.js';
import { DELIVERY_SETTINGS_SELECT, deliverySettingsSchema } from '../../lib/deliveryOptions.js';
import { mapPinSchema } from '../../lib/customerAddress.js';
import { setSellerPin } from '../../lib/sellerLocation.js';
import { APPROVED_SELLER, assertApprovedSeller, assertHasPayoutDetails } from '../../lib/eligibility.js';
import { registerStaffRoutes } from './warehouse.staff.js';
import { registerHouseStoreRoutes } from './warehouse.houseStore.js';

export const warehouseRouter = Router();

const createWarehouseSchema = z.object({
  name: z.string().min(1),
  addressLine: z.string().min(1),
  parish: z.string().default('Kingston'),
  lat: z.number(),
  lng: z.number(),
  // What resellers earn (as a % of this warehouse's own wholesale price) for
  // selling a SKU — see Warehouse.resellerCommissionPercent's doc comment.
  // Defaults to the schema's own default when omitted.
  resellerCommissionPercent: z.number().int().min(0).max(100).optional(),
});

// A warehouse operator registers their depot, including its spatial point —
// written via raw SQL since Prisma can't set a `geometry` column directly.
warehouseRouter.post('/', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = createWarehouseSchema.parse(req.body);

    // A dashboard-created staff login only ever works inside the warehouse(s)
    // it was added to — see User.staffOfUserId in schema.prisma.
    const me = await prisma.user.findUnique({ where: { id: req.user!.sub }, select: { staffOfUserId: true } });
    if (me?.staffOfUserId) throw new HttpError(403, "Staff accounts can't create warehouses");
    // Payouts for every warehouse go to the owner's one ledger account, so
    // the bank details from their onboarding application cover this one too.
    // The new warehouse itself starts PENDING_REVIEW (the column default)
    // and waits for IsleVendor's approval like any other application.
    await assertHasPayoutDetails(req.user!.sub);

    // Raw INSERT bypasses Prisma Client's id generation (its @default(uuid())
    // is applied client-side, not as a DB DEFAULT) — generate it ourselves.
    // resellerCommissionPercent, when omitted, falls back to the column's own
    // DB default (COALESCE) rather than a hardcoded literal here.
    const id = randomUUID();
    const [warehouse] = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO warehouses (id, user_id, name, address_line, parish, location, reseller_commission_percent)
      VALUES (${id}::uuid, ${req.user!.sub}::uuid, ${input.name}, ${input.addressLine}, ${input.parish},
              ST_SetSRID(ST_MakePoint(${input.lng}, ${input.lat}), 4326),
              COALESCE(${input.resellerCommissionPercent ?? null}, 20))
      RETURNING id
    `;

    res.status(201).json({ id: warehouse.id });
  } catch (err) {
    next(err);
  }
});

// Browse every IsleVendor-approved warehouse — used by resellers deciding
// who to apply to, and by drivers looking for businesses to deliver for.
warehouseRouter.get('/', async (req, res, next) => {
  try {
    const warehouses = await prisma.warehouse.findMany({
      where: APPROVED_SELLER,
      select: {
        id: true,
        name: true,
        addressLine: true,
        parish: true,
        resellerCommissionPercent: true,
        _count: { select: { products: true } },
      },
    });
    res.json(warehouses);
  } catch (err) {
    next(err);
  }
});

// The reseller-side "job board": every ACTIVE vacancy, across every
// warehouse, newest first — a warehouse with no active vacancy simply has
// no rows here (see Vacancy's doc comment in schema.prisma). Public, same
// openness as GET '/' above; applying still goes through the existing
// POST /authorizations (authorization.routes.ts).
warehouseRouter.get('/vacancies', async (req, res, next) => {
  try {
    const vacancies = await prisma.vacancy.findMany({
      where: { isActive: true },
      include: {
        warehouse: {
          select: {
            id: true,
            name: true,
            addressLine: true,
            parish: true,
            resellerCommissionPercent: true,
            _count: { select: { products: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(vacancies);
  } catch (err) {
    next(err);
  }
});

const createProductSchema = productShippingSchema.merge(productFreeShippingSchema).merge(productDeliverySchema).extend({
  warehouseId: z.string().uuid(),
  title: z.string().min(1),
  description: z.string().optional(),
  category: z.string().min(1),
  wholesalePriceJmd: z.number().positive(),
  // This warehouse's own B2B discount off its wholesale price — see
  // MasterProduct.discountPercent's doc comment for how it cascades into
  // the reseller's and platform's cut, and the customer's final price.
  discountPercent: z.number().int().min(0).max(90).default(0),
  condition: z.enum(['NEW', 'USED']).default('NEW'),
  // Free text shown to customers — return policy, warranty, care
  // instructions, etc.
  productDetails: z.string().max(4000).optional(),
  stockQuantity: z.number().int().min(0).default(0),
  // images[0] is the main photo; the rest are gallery-only. SKU is no
  // longer taken from the seller — it's generated server-side below.
  images: z.array(imageUrlSchema).min(1),
});

warehouseRouter.post('/products', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = createProductSchema.parse(req.body);

    // Which of the owner's (possibly several) warehouses this product
    // belongs to is an explicit choice on the add-product form, not
    // implied by whichever warehouse happens to be selected in the
    // dashboard's switcher — see warehouse/ProductsPanel.jsx.
    const { warehouse, access } = await assertWarehouseAccess(input.warehouseId, req.user!);
    await assertLocationOf(input.pickupLocationId, { warehouseId: warehouse.id });
    assertApprovedSeller(warehouse, 'warehouse');
    // Free shipping commits the warehouse's money: owner and admins only.
    if (input.offersFreeShipping && access === 'STAFF') throw new HttpError(403, 'Only a warehouse admin can offer free shipping');
    const free = freeShippingProductData(input, null, req.user!.sub);
    const delivery = productDeliveryData(input, null, await businessShippers({ warehouseId: warehouse.id }));

    const product = await createWithGeneratedSku(input.category, (sku) =>
      prisma.masterProduct.create({
        data: {
          warehouseId: input.warehouseId,
          sku,
          title: input.title,
          description: input.description,
          category: input.category,
          wholesalePriceJmd: input.wholesalePriceJmd,
          discountPercent: input.discountPercent,
          condition: input.condition,
          productDetails: input.productDetails,
          stockQuantity: input.stockQuantity,
          weightLb: input.weightLb ?? null,
          packagingWeightLb: input.packagingWeightLb ?? null,
          packageLengthIn: input.packageLengthIn ?? null,
          packageWidthIn: input.packageWidthIn ?? null,
          packageHeightIn: input.packageHeightIn ?? null,
          packageType: input.packageType ?? null,
          isFragile: input.isFragile ?? false,
          isPerishable: input.isPerishable ?? false,
          needsRefrigeration: input.needsRefrigeration ?? false,
          pickupLocationId: input.pickupLocationId ?? null,
          ...free.data,
          ...delivery,
          imageUrl: input.images[0],
          images: input.images,
        },
      }),
    );
    if (free.enabled) {
      await recordAuditEvent(req, { action: 'product.free_shipping_enabled', targetType: 'master_product', targetId: product.id, metadata: { policyVersion: FREE_SHIPPING_POLICY_VERSION, warehouseId: warehouse.id } });
    }

    res.status(201).json(product);
  } catch (err) {
    next(err);
  }
});

async function assertProductAccess(productId: string, user: NonNullable<Request['user']>) {
  const product = await prisma.masterProduct.findUnique({ where: { id: productId } });
  if (!product) throw new HttpError(404, 'Product not found');
  await assertWarehouseAccess(product.warehouseId, user);
  return product;
}

const updateProductSchema = productShippingSchema.merge(productFreeShippingSchema).merge(productDeliverySchema).extend({
  title: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  category: z.string().min(1).optional(),
  wholesalePriceJmd: z.number().positive().optional(),
  discountPercent: z.number().int().min(0).max(90).optional(),
  condition: z.enum(['NEW', 'USED']).optional(),
  productDetails: z.string().max(4000).nullable().optional(),
  stockQuantity: z.number().int().min(0).optional(),
  images: z.array(imageUrlSchema).min(1).optional(),
  isActive: z.boolean().optional(),
});

// Edit a product's fields, and/or suspend/unsuspend it (isActive) — one
// endpoint for both, since the dashboard's edit form and its suspend toggle
// are really the same "update this product" action.
warehouseRouter.patch('/products/:id', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const { images, offersFreeShipping, freeShippingAcknowledged, freeShippingPolicyVersion, blockedDeliveryMethods, blockedCourierIds, freeShippingOption, ownDeliveryFeeJmd, ...rest } =
      updateProductSchema.parse(req.body);
    const product = await assertProductAccess(String(req.params.id), req.user!);
    await assertLocationOf(rest.pickupLocationId, { warehouseId: product.warehouseId });
    // Which shipper the free shipping is by changes what the warehouse pays.
    const changesFreeShipper = freeShippingOption !== undefined && (freeShippingOption ?? null) !== product.freeShippingOption && product.offersFreeShipping;
    if ((offersFreeShipping && !product.offersFreeShipping) || changesFreeShipper) {
      // Free shipping commits the warehouse's money: owner and admins only.
      await assertWarehouseAccess(product.warehouseId, req.user!, { adminOnly: true });
    }
    const free = freeShippingProductData({ offersFreeShipping, freeShippingAcknowledged, freeShippingPolicyVersion }, product, req.user!.sub);
    const delivery = productDeliveryData({ blockedDeliveryMethods, blockedCourierIds, freeShippingOption, ownDeliveryFeeJmd, offersFreeShipping }, product, await businessShippers({ warehouseId: product.warehouseId }));

    const updated = await prisma.masterProduct.update({
      where: { id: product.id },
      // imageUrl always mirrors images[0] — see schema.prisma comment.
      data: { ...rest, ...free.data, ...delivery, ...(images ? { images, imageUrl: images[0] } : {}) },
    });
    if (free.enabled) {
      await recordAuditEvent(req, { action: 'product.free_shipping_enabled', targetType: 'master_product', targetId: product.id, metadata: { policyVersion: FREE_SHIPPING_POLICY_VERSION, warehouseId: product.warehouseId } });
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// Permanently removes a product — blocked if any reseller has it listed, since
// that would silently vanish items off their storefronts. Suspend instead.
warehouseRouter.delete('/products/:id', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const product = await assertProductAccess(String(req.params.id), req.user!);

    const listingCount = await prisma.storeListing.count({ where: { masterProductId: product.id } });
    if (listingCount > 0) {
      throw new HttpError(409, 'This product is listed by one or more resellers — suspend it instead, or ask them to remove it first');
    }

    await prisma.masterProduct.delete({ where: { id: product.id } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

warehouseRouter.get('/products', async (req, res, next) => {
  try {
    const products = await prisma.masterProduct.findMany({
      where: { warehouseId: req.query.warehouseId as string | undefined },
      orderBy: { createdAt: 'desc' },
    });
    res.json(products);
  } catch (err) {
    next(err);
  }
});

// The warehouse dashboard's landing check: every warehouse this user can
// operate — ones they own (an owner can run more than one depot) plus any
// they've been added to as ADMIN/STAFF — each tagged with `accessRole` so the
// dashboard knows which tabs to show. Empty means "create your first
// warehouse" for an owner, or "ask your admin to add you" for a staff login.
//
// Only the owner gets the full row (payout/bank details, TRN, KYC document
// links); anyone else gets just what running the dashboard needs.
const NON_OWNER_WAREHOUSE_FIELDS = {
  id: true,
  name: true,
  addressLine: true,
  parish: true,
  town: true,
  coverageParishes: true,
  operatingHours: true,
  resellerCommissionPercent: true,
  applicantStatus: true,
  offersIsleDash: true,
  offersSellerDelivery: true,
  sellerDeliveryFeeJmd: true,
  sellerDeliveryNote: true,
  offersPickup: true,
  pickupInstructions: true,
  pinLatitude: true,
  pinLongitude: true,
} as const;

warehouseRouter.get('/mine', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const userId = req.user!.sub;
    const [owned, memberships] = await Promise.all([
      prisma.warehouse.findMany({ where: { userId } }),
      prisma.warehouseMember.findMany({
        where: { userId },
        select: { role: true, warehouse: { select: NON_OWNER_WAREHOUSE_FIELDS } },
      }),
    ]);

    const warehouses = [
      ...owned.map((w) => ({ ...w, accessRole: 'OWNER' as WarehouseAccess })),
      ...memberships.map((m) => ({ ...m.warehouse, accessRole: m.role as WarehouseAccess })),
    ].sort((a, b) => a.name.localeCompare(b.name));

    res.json(warehouses);
  } catch (err) {
    next(err);
  }
});

const updateWarehouseSchema = z.object({
  resellerCommissionPercent: z.number().int().min(0).max(100).optional(),
});

// Edit warehouse settings — today just the reseller commission % that
// Vacancy postings (below) advertise to prospective resellers.
warehouseRouter.patch('/:warehouseId', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = updateWarehouseSchema.parse(req.body);
    const { warehouse } = await assertWarehouseAccess(String(req.params.warehouseId), req.user!, { adminOnly: true });

    const updated = await prisma.warehouse.update({ where: { id: warehouse.id }, data: input });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// Which delivery options this warehouse offers customers — it packs and
// ships its resellers' orders, so these apply to everything sold from its
// stock. Owner or warehouse admin only, like the commission above.
warehouseRouter.put('/:warehouseId/delivery-options', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = deliverySettingsSchema.parse(req.body);
    const { warehouse } = await assertWarehouseAccess(String(req.params.warehouseId), req.user!, { adminOnly: true });
    const updated = await prisma.warehouse.update({ where: { id: warehouse.id }, data: input, select: { id: true, ...DELIVERY_SETTINGS_SELECT } });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// Where this warehouse is on the map — what IsleDash measures delivery
// distance from, and where drivers are sent to collect (lib/sellerLocation.ts).
warehouseRouter.put('/:warehouseId/location', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const { warehouse } = await assertWarehouseAccess(String(req.params.warehouseId), req.user!, { adminOnly: true });
    const pin = await setSellerPin('warehouse', warehouse.id, mapPinSchema.parse(req.body));
    res.json(pin);
  } catch (err) {
    next(err);
  }
});

const vacancySchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
});

// This warehouse's own vacancy postings (owner-side "Vacancies" tab) —
// active or not, unlike the public GET /vacancies above which only ever
// shows active ones to resellers.
warehouseRouter.get('/:warehouseId/vacancies', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    await assertWarehouseAccess(String(req.params.warehouseId), req.user!);

    const vacancies = await prisma.vacancy.findMany({
      where: { warehouseId: String(req.params.warehouseId) },
      orderBy: { createdAt: 'desc' },
    });
    res.json(vacancies);
  } catch (err) {
    next(err);
  }
});

warehouseRouter.post('/:warehouseId/vacancies', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = vacancySchema.parse(req.body);
    const { warehouse } = await assertWarehouseAccess(String(req.params.warehouseId), req.user!);

    const vacancy = await prisma.vacancy.create({
      data: { warehouseId: warehouse.id, title: input.title, description: input.description },
    });
    res.status(201).json(vacancy);
  } catch (err) {
    next(err);
  }
});

async function assertVacancyAccess(vacancyId: string, user: NonNullable<Request['user']>) {
  const vacancy = await prisma.vacancy.findUnique({ where: { id: vacancyId } });
  if (!vacancy) throw new HttpError(404, 'Vacancy not found');
  await assertWarehouseAccess(vacancy.warehouseId, user);
  return vacancy;
}

const updateVacancySchema = z.object({
  title: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  isActive: z.boolean().optional(),
});

// Edit a vacancy's fields, and/or toggle it active/inactive — one endpoint
// for both, same "edit form and its suspend toggle are the same action"
// pattern as PATCH /products/:id.
warehouseRouter.patch('/vacancies/:id', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = updateVacancySchema.parse(req.body);
    const vacancy = await assertVacancyAccess(String(req.params.id), req.user!);

    const updated = await prisma.vacancy.update({ where: { id: vacancy.id }, data: input });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

warehouseRouter.delete('/vacancies/:id', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const vacancy = await assertVacancyAccess(String(req.params.id), req.user!);
    await prisma.vacancy.delete({ where: { id: vacancy.id } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Reseller applications to sell this warehouse's stock (see authorization.routes.ts
// for the reseller-side "apply" endpoint).
warehouseRouter.get('/:warehouseId/authorizations', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    await assertWarehouseAccess(String(req.params.warehouseId), req.user!);

    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const authorizations = await prisma.resellerAuthorization.findMany({
      where: {
        warehouseId: String(req.params.warehouseId),
        ...(status ? { status: status as 'PENDING' | 'APPROVED' | 'SUSPENDED' | 'REJECTED' } : {}),
      },
      // Store row (ISLE-102 registration/KYC fields — resellerType, TRN,
      // socials, id doc, etc.) plus the owning user's contact info, so the
      // warehouse has everything it needs to decide on an application.
      // Payout/bank details are stripped below — they're the reseller's
      // private info and never shown to a warehouse.
      include: { store: { include: { user: { select: { fullName: true, email: true, phoneNumber: true } } } } },
      orderBy: { requestedAt: 'desc' },
    });
    res.json(
      authorizations.map(({ store, ...rest }) => {
        const { payoutMethod, bankName, accountHolderName, accountNumber, branchCode, lynkWalletId, ...publicStore } = store;
        return { ...rest, store: publicStore };
      }),
    );
  } catch (err) {
    next(err);
  }
});

// Driver applications to become a courier for this warehouse (see
// delivery.routes.ts for the driver-side "apply" endpoint).
warehouseRouter.get('/:warehouseId/delivery-applications', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    await assertWarehouseAccess(String(req.params.warehouseId), req.user!);

    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const applications = await prisma.deliveryApplication.findMany({
      where: {
        warehouseId: String(req.params.warehouseId),
        ...(status ? { status: status as 'PENDING' | 'APPROVED' | 'SUSPENDED' | 'REJECTED' } : {}),
      },
      include: {
        driver: { include: { user: { select: { fullName: true, email: true, phoneNumber: true } } } },
        // Driver messages the business hasn't opened yet.
        _count: { select: { messages: { where: { senderSide: 'DRIVER', readAt: null } } } },
      },
      orderBy: { requestedAt: 'desc' },
    });
    // Payout/bank details are the driver's private info — never sent to the
    // warehouse/shop they deliver for.
    res.json(
      applications.map(({ driver, _count, ...rest }) => {
        const { payoutMethod, bankName, accountHolderName, accountNumber, branchCode, lynkWalletId, ...publicDriver } = driver;
        return { ...rest, driver: publicDriver, unreadMessages: _count.messages };
      }),
    );
  } catch (err) {
    next(err);
  }
});

async function assertResellerRelationship(warehouseId: string, storeId: string) {
  const authorization = await prisma.resellerAuthorization.findUnique({
    where: { storeId_warehouseId: { storeId, warehouseId } },
  });
  if (!authorization || authorization.status === 'REJECTED') {
    throw new HttpError(404, 'This store has no relationship with your warehouse');
  }
  return authorization;
}

// Which of this warehouse's products has this specific reseller been
// granted permission to sell? Powers the "assign items" checklist.
warehouseRouter.get('/:warehouseId/resellers/:storeId/grants', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    await assertWarehouseAccess(String(req.params.warehouseId), req.user!);
    await assertResellerRelationship(String(req.params.warehouseId), String(req.params.storeId));

    const grants = await prisma.resellerProductGrant.findMany({
      where: { storeId: String(req.params.storeId), masterProduct: { warehouseId: String(req.params.warehouseId) } },
      select: { masterProductId: true },
    });
    res.json(grants.map((g) => g.masterProductId));
  } catch (err) {
    next(err);
  }
});

const setGrantSchema = z.object({
  masterProductId: z.string().uuid(),
  granted: z.boolean(),
});

// The core of "only what's been added to their account is sellable": the
// warehouse toggles a single product's grant for a specific reseller.
// Granting also lists it under the reseller's store right away (priced the
// same live way as everywhere else — see lib/pricing.ts) rather than
// leaving that as a separate manual step for the reseller; the reseller can
// still remove it themselves afterward (DELETE /commerce/stores/:id/listings/:id)
// if they don't want to carry it. Revoking mirrors this: it un-lists it too.
warehouseRouter.put('/:warehouseId/resellers/:storeId/grants', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = setGrantSchema.parse(req.body);
    const warehouseId = String(req.params.warehouseId);
    const storeId = String(req.params.storeId);

    const { warehouse } = await assertWarehouseAccess(warehouseId, req.user!);
    assertApprovedSeller(warehouse, 'warehouse');
    await assertResellerRelationship(warehouseId, storeId);

    const product = await prisma.masterProduct.findUnique({ where: { id: input.masterProductId } });
    if (!product || product.warehouseId !== warehouseId) {
      throw new HttpError(404, 'Product not found in this warehouse');
    }

    if (input.granted) {
      const { retailTotalJmd } = computeAffiliatePricing({
        wholesalePriceJmd: product.wholesalePriceJmd.toString(),
        discountPercent: product.discountPercent,
        resellerCommissionPercent: warehouse.resellerCommissionPercent,
      });

      await prisma.$transaction([
        prisma.resellerProductGrant.upsert({
          where: { storeId_masterProductId: { storeId, masterProductId: product.id } },
          create: { storeId, masterProductId: product.id },
          update: {},
        }),
        prisma.storeListing.upsert({
          where: { storeId_masterProductId: { storeId, masterProductId: product.id } },
          create: { storeId, masterProductId: product.id, retailPriceJmd: retailTotalJmd.toFixed(2) },
          update: { isActive: true, retailPriceJmd: retailTotalJmd.toFixed(2) },
        }),
      ]);
    } else {
      await prisma.$transaction([
        prisma.resellerProductGrant.deleteMany({ where: { storeId, masterProductId: product.id } }),
        prisma.storeListing.updateMany({ where: { storeId, masterProductId: product.id }, data: { isActive: false } }),
      ]);
    }

    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// The warehouse's packing queue when filtered to ?status=PACKING, or —
// called with no status — the "Orders" dashboard tab's full order history,
// each row including its item title and rating/feedback if the customer has
// left one (see dispatch.routes.ts for the "mark ready for pickup" transition).
warehouseRouter.get('/:warehouseId/orders', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    await assertWarehouseAccess(String(req.params.warehouseId), req.user!);

    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const orders = await prisma.order.findMany({
      where: {
        warehouseId: String(req.params.warehouseId),
        // Return pickups aren't orders to pack; they show under Returns.
        returnOfOrderId: null,
        ...(status ? { status: status as 'PACKING' | 'READY_FOR_PICKUP' | 'PICKED_UP' | 'DELIVERED' } : {}),
      },
      include: {
        resellerStore: { select: { storeName: true } },
        storeListing: { select: { masterProduct: { select: { title: true } } } },
        // Every item in the order, and the customer's rating of each.
        items: { orderBy: { createdAt: 'asc' } },
        ratings: true,
        refund: true,
        // Buyer name/phone — shown on the Packing Queue's printed shipping
        // label (see printLabel.js) alongside the delivery address.
        customer: { select: { fullName: true, phoneNumber: true } },
        driver: { select: { fullName: true, phoneNumber: true, driverProfile: { select: { isOnline: true } } } },
        trackingEvents: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(orders);
  } catch (err) {
    next(err);
  }
});

const refundOrderSchema = z.object({
  reason: z.string().min(1),
});

// Reverses one of this warehouse's AFFILIATE orders — see
// ledger.service.ts's refundOrder for what that actually unwinds.
warehouseRouter.post(
  '/:warehouseId/orders/:orderId/refund',
  requireAuth,
  requireRole(UserRole.WAREHOUSE, UserRole.ADMIN),
  async (req, res, next) => {
    try {
      // Money going back out — owner/admins only, not plain staff.
      await assertWarehouseAccess(String(req.params.warehouseId), req.user!, { adminOnly: true });
      const { reason } = refundOrderSchema.parse(req.body);

      const order = await prisma.order.findUnique({ where: { id: String(req.params.orderId) } });
      if (!order || order.warehouseId !== req.params.warehouseId) {
        throw new HttpError(404, 'Order not found for this warehouse');
      }

      const refunded = await refundOrder(order.id, req.user!.sub, reason);
      res.json(refunded);
    } catch (err) {
      next(err);
    }
  },
);

// Feedback (rating + optional written comment) left on this warehouse's
// stock. An AFFILIATE order's item is a StoreListing, which both the
// warehouse that supplied it and the reseller who sold it can see feedback
// for — this query and commerce.routes.ts's GET /stores/:storeId/feedback
// are the same rows filtered from each side's own relationship to that
// listing. A STORE order's feedback never appears here — see shop.routes.ts.
warehouseRouter.get('/:warehouseId/feedback', requireAuth, requireRole(UserRole.WAREHOUSE, UserRole.ADMIN), async (req, res, next) => {
  try {
    await assertWarehouseAccess(String(req.params.warehouseId), req.user!);

    const feedback = await prisma.productRating.findMany({
      where: { storeListing: { masterProduct: { warehouseId: String(req.params.warehouseId) } } },
      include: {
        customer: { select: { fullName: true } },
        storeListing: {
          select: {
            masterProduct: { select: { title: true } },
            store: { select: { storeName: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(feedback);
  } catch (err) {
    next(err);
  }
});

registerStaffRoutes(warehouseRouter);
registerHouseStoreRoutes(warehouseRouter);
