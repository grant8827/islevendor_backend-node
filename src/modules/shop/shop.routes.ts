import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { UserRole } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { DELIVERY_SETTINGS_SELECT, deliverySettingsSchema } from '../../lib/deliveryOptions.js';
import { mapPinSchema } from '../../lib/customerAddress.js';
import { setSellerPin } from '../../lib/sellerLocation.js';
import { APPROVED_SELLER, assertApprovedSeller, assertHasPayoutDetails } from '../../lib/eligibility.js';
import { imageUrlSchema } from '../../lib/validation.js';
import { productShippingSchema } from '../../lib/productShipping.js';
import { assertLocationOf } from '../../lib/logistics.js';
import { FREE_SHIPPING_POLICY_VERSION, freeShippingProductData, productFreeShippingSchema } from '../../lib/freeShipping.js';
import { businessShippers, productDeliveryData, productDeliverySchema } from '../../lib/itemDelivery.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { createWithGeneratedSku } from '../../lib/sku.js';
import { refundOrder } from '../ledger/ledger.service.js';

export const shopRouter = Router();

const createShopSchema = z.object({
  shopName: z.string().min(1),
  slug: z
    .string()
    .min(3)
    .regex(/^[a-z0-9\-]+$/, 'Slug may only contain lowercase letters, numbers and hyphens'),
  addressLine: z.string().min(1),
  parish: z.string().default('Kingston'),
  lat: z.number(),
  lng: z.number(),
});

// Slugs are public URL paths (/shop/:slug, /store/:slug) shared across two
// separate tables (shops, reseller_stores) — each is unique within its own
// table, but nothing stops the same slug existing in both unless we check
// here too.
async function assertSlugAvailable(slug: string) {
  const [shop, resellerStore] = await Promise.all([
    prisma.shop.findUnique({ where: { slug } }),
    prisma.resellerStore.findUnique({ where: { slug } }),
  ]);
  if (shop || resellerStore) throw new HttpError(409, 'That store slug is already taken');
}

// A shop owner registers their small business, including its spatial point
// (needed for driver dispatch, same as a warehouse) — written via raw SQL
// since Prisma can't set a `geometry` column directly.
shopRouter.post('/', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = createShopSchema.parse(req.body);
    await assertSlugAvailable(input.slug);
    // Same as a second warehouse: the owner's onboarding payout details cover
    // it, and it starts PENDING_REVIEW (the column default) until approved.
    await assertHasPayoutDetails(req.user!.sub);

    const id = randomUUID();
    const [shop] = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO shops (id, user_id, shop_name, slug, address_line, parish, location)
      VALUES (${id}::uuid, ${req.user!.sub}::uuid, ${input.shopName}, ${input.slug}, ${input.addressLine}, ${input.parish},
              ST_SetSRID(ST_MakePoint(${input.lng}, ${input.lat}), 4326))
      RETURNING id
    `;

    res.status(201).json({ id: shop.id });
  } catch (err) {
    next(err);
  }
});

// Browse every IsleVendor-approved shop — used by drivers deciding who to
// apply to deliver for (mirrors warehouseRouter's GET '/').
shopRouter.get('/', async (req, res, next) => {
  try {
    const shops = await prisma.shop.findMany({
      where: APPROVED_SELLER,
      select: { id: true, shopName: true, addressLine: true, parish: true, _count: { select: { products: true } } },
    });
    res.json(shops);
  } catch (err) {
    next(err);
  }
});

// The shop dashboard's landing check: every shop this user owns (an owner
// can run more than one), so the dashboard can offer a selector — or the
// "create your first shop" form if this is empty.
shopRouter.get('/mine', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const shops = await prisma.shop.findMany({
      where: { userId: req.user!.sub },
      orderBy: { shopName: 'asc' },
    });
    res.json(shops);
  } catch (err) {
    next(err);
  }
});

async function assertOwnsShop(shopId: string, userId: string, isAdmin: boolean) {
  const shop = await prisma.shop.findUnique({ where: { id: shopId } });
  if (!shop) throw new HttpError(404, 'Shop not found');
  if (shop.userId !== userId && !isAdmin) throw new HttpError(403, 'You do not own this shop');
  return shop;
}

// Which delivery options this shop offers its customers at checkout.
shopRouter.put('/:shopId/delivery-options', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = deliverySettingsSchema.parse(req.body);
    const shop = await assertOwnsShop(String(req.params.shopId), req.user!.sub, req.user!.role === UserRole.ADMIN);
    const updated = await prisma.shop.update({ where: { id: shop.id }, data: input, select: { id: true, pickupAddress: true, ...DELIVERY_SETTINGS_SELECT } });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// Where this shop is on the map — what IsleDash measures delivery
// distance from, and where drivers are sent to collect (lib/sellerLocation.ts).
shopRouter.put('/:shopId/location', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const shop = await assertOwnsShop(String(req.params.shopId), req.user!.sub, req.user!.role === UserRole.ADMIN);
    const pin = await setSellerPin('shop', shop.id, mapPinSchema.parse(req.body));
    res.json(pin);
  } catch (err) {
    next(err);
  }
});

const createProductSchema = productShippingSchema.merge(productFreeShippingSchema).merge(productDeliverySchema).extend({
  shopId: z.string().uuid(),
  title: z.string().min(1),
  description: z.string().optional(),
  category: z.string().min(1),
  priceJmd: z.number().positive(),
  discountPercent: z.number().int().min(0).max(90).default(0),
  isFeatured: z.boolean().default(false),
  stockQuantity: z.number().int().min(0).default(0),
  // images[0] is the main photo; the rest are gallery-only. SKU is no
  // longer taken from the seller — it's generated server-side below.
  images: z.array(imageUrlSchema).min(1),
});

shopRouter.post('/products', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const input = createProductSchema.parse(req.body);
    const shop = await assertOwnsShop(input.shopId, req.user!.sub, req.user!.role === UserRole.ADMIN);
    assertApprovedSeller(shop, 'shop');
    await assertLocationOf(input.pickupLocationId, { shopId: shop.id });
    const free = freeShippingProductData(input, null, req.user!.sub);
    const delivery = productDeliveryData(input, null, await businessShippers({ shopId: shop.id }));

    const product = await createWithGeneratedSku(input.category, (sku) =>
      prisma.shopProduct.create({
        data: {
          shopId: input.shopId,
          sku,
          title: input.title,
          description: input.description,
          category: input.category,
          priceJmd: input.priceJmd,
          discountPercent: input.discountPercent,
          isFeatured: input.isFeatured,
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
      await recordAuditEvent(req, { action: 'product.free_shipping_enabled', targetType: 'shop_product', targetId: product.id, metadata: { policyVersion: FREE_SHIPPING_POLICY_VERSION, shopId: shop.id } });
    }

    res.status(201).json(product);
  } catch (err) {
    next(err);
  }
});

shopRouter.get('/products', async (req, res, next) => {
  try {
    const products = await prisma.shopProduct.findMany({
      where: { shopId: req.query.shopId as string | undefined },
      orderBy: { createdAt: 'desc' },
    });
    res.json(products);
  } catch (err) {
    next(err);
  }
});

async function assertOwnsProduct(productId: string, userId: string, isAdmin: boolean) {
  const product = await prisma.shopProduct.findUnique({ where: { id: productId }, include: { shop: true } });
  if (!product) throw new HttpError(404, 'Product not found');
  if (product.shop.userId !== userId && !isAdmin) throw new HttpError(403, 'You do not own this product');
  return product;
}

const updateProductSchema = productShippingSchema.merge(productFreeShippingSchema).merge(productDeliverySchema).extend({
  title: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  category: z.string().min(1).optional(),
  priceJmd: z.number().positive().optional(),
  discountPercent: z.number().int().min(0).max(90).optional(),
  isFeatured: z.boolean().optional(),
  stockQuantity: z.number().int().min(0).optional(),
  images: z.array(imageUrlSchema).min(1).optional(),
  isActive: z.boolean().optional(),
});

// Edit a product's fields, and/or suspend/unsuspend it — one endpoint for
// both, mirroring warehouse.routes.ts's PATCH /products/:id.
shopRouter.patch('/products/:id', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const { images, offersFreeShipping, freeShippingAcknowledged, freeShippingPolicyVersion, blockedDeliveryMethods, blockedCourierIds, freeShippingOption, ownDeliveryFeeJmd, ...rest } =
      updateProductSchema.parse(req.body);
    const product = await assertOwnsProduct(String(req.params.id), req.user!.sub, req.user!.role === UserRole.ADMIN);
    await assertLocationOf(rest.pickupLocationId, { shopId: product.shopId });
    const free = freeShippingProductData({ offersFreeShipping, freeShippingAcknowledged, freeShippingPolicyVersion }, product, req.user!.sub);
    const delivery = productDeliveryData({ blockedDeliveryMethods, blockedCourierIds, freeShippingOption, ownDeliveryFeeJmd, offersFreeShipping }, product, await businessShippers({ shopId: product.shopId }));

    // imageUrl always mirrors images[0] — see schema.prisma comment.
    const updated = await prisma.shopProduct.update({
      where: { id: product.id },
      data: { ...rest, ...free.data, ...delivery, ...(images ? { images, imageUrl: images[0] } : {}) },
    });
    if (free.enabled) {
      await recordAuditEvent(req, { action: 'product.free_shipping_enabled', targetType: 'shop_product', targetId: product.id, metadata: { policyVersion: FREE_SHIPPING_POLICY_VERSION, shopId: product.shopId } });
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// A shop's products have no separate "listing" layer (the shop sells its own
// items directly), so — unlike a warehouse SKU — nothing else references a
// shop product, and it's always safe to remove outright.
shopRouter.delete('/products/:id', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    const product = await assertOwnsProduct(String(req.params.id), req.user!.sub, req.user!.role === UserRole.ADMIN);
    await prisma.shopProduct.delete({ where: { id: product.id } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Driver applications to become a courier for this shop (see
// delivery.routes.ts for the driver-side "apply" endpoint).
shopRouter.get('/:shopId/delivery-applications', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    await assertOwnsShop(String(req.params.shopId), req.user!.sub, req.user!.role === UserRole.ADMIN);

    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const applications = await prisma.deliveryApplication.findMany({
      where: {
        shopId: String(req.params.shopId),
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

// The shop's packing queue when filtered to ?status=PACKING, or — called
// with no status — the "Orders" dashboard tab's full order history, each
// row including its item title and rating/feedback if the customer has left
// one (see dispatch.routes.ts for the "mark ready for pickup" transition).
shopRouter.get('/:shopId/orders', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    await assertOwnsShop(String(req.params.shopId), req.user!.sub, req.user!.role === UserRole.ADMIN);

    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const orders = await prisma.order.findMany({
      where: {
        shopId: String(req.params.shopId),
        // Return pickups aren't orders to pack; they show under Returns.
        returnOfOrderId: null,
        ...(status ? { status: status as 'PACKING' | 'READY_FOR_PICKUP' | 'PICKED_UP' | 'DELIVERED' } : {}),
      },
      include: {
        shopProduct: { select: { title: true } },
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

// Reverses one of this shop's STORE orders — see ledger.service.ts's
// refundOrder for what that actually unwinds.
shopRouter.post(
  '/:shopId/orders/:orderId/refund',
  requireAuth,
  requireRole(UserRole.STORE, UserRole.ADMIN),
  async (req, res, next) => {
    try {
      await assertOwnsShop(String(req.params.shopId), req.user!.sub, req.user!.role === UserRole.ADMIN);
      const { reason } = refundOrderSchema.parse(req.body);

      const order = await prisma.order.findUnique({ where: { id: String(req.params.orderId) } });
      if (!order || order.shopId !== req.params.shopId) {
        throw new HttpError(404, 'Order not found for this shop');
      }

      const refunded = await refundOrder(order.id, req.user!.sub, reason);
      res.json(refunded);
    } catch (err) {
      next(err);
    }
  },
);

// Feedback (rating + optional written comment) left on this shop's own
// products — a STORE order's feedback is only ever visible here, unlike an
// AFFILIATE order's (see warehouse.routes.ts / commerce.routes.ts for that
// warehouse+reseller pair).
shopRouter.get('/:shopId/feedback', requireAuth, requireRole(UserRole.STORE, UserRole.ADMIN), async (req, res, next) => {
  try {
    await assertOwnsShop(String(req.params.shopId), req.user!.sub, req.user!.role === UserRole.ADMIN);

    const feedback = await prisma.productRating.findMany({
      where: { shopProduct: { shopId: String(req.params.shopId) } },
      include: {
        customer: { select: { fullName: true } },
        shopProduct: { select: { title: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(feedback);
  } catch (err) {
    next(err);
  }
});
