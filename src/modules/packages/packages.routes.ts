import { Router } from 'express';
import { z } from 'zod';
import { UserRole, type Order, type OrderPackage, type PackageScanType } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth, requireRole, type AuthTokenPayload } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { assertOrderAccess, toOrderDto, type OrderAccess } from '../../lib/orderAccess.js';
import { getSocketServer } from '../../lib/socket.js';
import { userRoom } from '../../lib/sessions.js';
import { logTrackingEvent } from '../../lib/tracking.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { isAcceptedByOrderSeller, isEligibleDriver } from '../../lib/driverEligibility.js';
import { driverFitProblem, needsOfOrder, VEHICLE_LABELS } from '../../lib/vehicleCapacity.js';
import { ITEMS_IN_ORDER, toItemView } from '../../lib/orderItems.js';
import { claimJobForDriver } from '../dispatch/dispatch.gateway.js';
import { loadOrderForSeller } from '../dispatch/dispatch.routes.js';
import { releaseEscrowForOrder } from '../ledger/ledger.service.js';
import { codeMatches, issueDeliveryCode, lockedMessage, MAX_CODE_ATTEMPTS, RESEND_INTERVAL_SECONDS, sendDeliveryCode, vendorContact } from '../../lib/deliveryCode.js';
import crypto from 'node:crypto';
import {
  assertAll,
  ensureShipmentNumber,
  hashLabelCode,
  isActive,
  labelCodeOf,
  labelCodeSchema,
  movePackages,
  packageData,
  packagesInputSchema,
  packageView,
  packedSummary,
  quoteExcess,
  suggestedPackages,
  trackingNumberOf,
} from '../../lib/packages.js';

// Shipments and packages (lib/packages.ts): the seller sets up the boxes,
// prints a label for each and confirms they're attached; the driver scans
// every box at pickup and again at the door; an admin approves the
// exceptions. Mounted at /api, so paths sit beside dispatch's own.
export const packagesRouter = Router();

const SELLER_ROLES = [UserRole.WAREHOUSE, UserRole.STORE, UserRole.ADMIN] as const;
const sellerRoom = (o: Pick<Order, 'shopId' | 'warehouseId'>) => (o.shopId ? `shop_${o.shopId}` : `warehouse_${o.warehouseId}`);
const byPlace = { orderBy: { sequence: 'asc' } } as const;

/** Tells the seller's dashboard, and the customer, that packages moved. */
function emitPackages(order: Pick<Order, 'id' | 'shopId' | 'warehouseId' | 'customerId'>, event: Record<string, unknown> = {}) {
  const io = getSocketServer();
  io.to(sellerRoom(order)).emit('PACKAGES_UPDATED', { orderId: order.id, ...event });
  io.to(userRoom(order.customerId)).emit('PACKAGES_UPDATED', { orderId: order.id });
}

/** The driver on an order, as its seller, the customer or an admin may see them — never their documents. */
async function driverCard(order: Pick<Order, 'driverId'>, access: OrderAccess) {
  if (!order.driverId || access === 'DRIVER' || access === 'RESELLER') return null;
  const d = await prisma.user.findUnique({
    where: { id: order.driverId },
    select: {
      fullName: true,
      phoneNumber: true,
      driverProfile: { select: { referenceId: true, vehicleType: true, vehicleMake: true, vehicleModel: true, licensePlate: true, applicantStatus: true } },
    },
  });
  if (!d) return null;
  const p = d.driverProfile;
  return {
    name: d.fullName,
    // The customer reaches the driver through the order; sellers and admins call them.
    phoneNumber: access === 'CUSTOMER' ? null : d.phoneNumber,
    reference: p?.referenceId ?? null,
    verified: p?.applicantStatus === 'APPROVED',
    vehicle: p?.vehicleType ? VEHICLE_LABELS[p.vehicleType] : null,
    vehicleDescription: [p?.vehicleMake, p?.vehicleModel].filter(Boolean).join(' ') || null,
    licensePlate: access === 'CUSTOMER' ? null : (p?.licensePlate ?? null),
  };
}

/** Everything about an order's packages for `access`. */
async function shipmentView(order: Order, access: OrderAccess) {
  const packages = await prisma.orderPackage.findMany({ where: { orderId: order.id }, ...byPlace });
  const seller = access === 'ADMIN' || access === 'WAREHOUSE' || access === 'SHOP';
  const excess = seller && packages.length ? quoteExcess(order, packedSummary(packages)) : null;
  const scans = seller
    ? await prisma.packageScanEvent.findMany({
        where: { orderId: order.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, scanType: true, result: true, reason: true, createdAt: true, latitude: true, longitude: true, package: { select: { trackingNumber: true } }, actor: { select: { fullName: true } } },
      })
    : [];
  return {
    orderId: order.id,
    status: order.status,
    deliveryMethod: order.deliveryMethod,
    shipmentNumber: order.shipmentNumber,
    packages: packages.map((p) => packageView(p, access)),
    driver: await driverCard(order, access),
    // Whether there's a delivery receipt yet.
    hasProof: Boolean(await prisma.deliveryProof.count({ where: { orderId: order.id } })),
    // The delivery code's state — never the code — for IsleVendor and the
    // vendor, who resets it after a lock.
    ...(seller && {
      deliveryCode: order.deliveryCodeVersion
        ? { attempts: order.deliveryCodeAttempts, locked: Boolean(order.deliveryCodeLockedAt), verified: Boolean(order.deliveryCodeVerifiedAt), sentAt: order.deliveryCodeSentAt }
        : null,
    }),
    ...(seller && {
      labelsAttachedAt: order.labelsAttachedAt,
      packedWeightLb: order.packedWeightLb === null ? null : Number(order.packedWeightLb),
      quotedWeightLb: order.deliveryWeightLb === null ? null : Number(order.deliveryWeightLb),
      exceedsQuote: order.packagesExceedQuote ? (excess ?? 'Bigger or heavier than quoted') : null,
      overrideApprovedAt: order.packageOverrideAt,
      overrideReason: order.packageOverrideReason,
      // A first guess to start from, before any are saved.
      suggested: packages.length === 0 && order.status === 'PACKING' ? await suggestedPackages(prisma, order.id) : null,
      scans: scans.map((s) => ({ ...s, latitude: s.latitude === null ? null : Number(s.latitude), longitude: s.longitude === null ? null : Number(s.longitude), trackingNumber: s.package?.trackingNumber ?? null, by: s.actor.fullName, package: undefined, actor: undefined })),
    }),
  };
}

// GET /api/dispatch/orders/:id/packages — anyone on the order: the seller
// gets everything bar the label codes, the driver the physical details, the
// customer tracking numbers and progress.
packagesRouter.get('/dispatch/orders/:id/packages', requireAuth, async (req, res, next) => {
  try {
    const { order, access } = await assertOrderAccess(String(req.params.id), req.user!);
    res.json(await shipmentView(order, access));
  } catch (err) {
    next(err);
  }
});

// PUT /api/dispatch/orders/:id/packages — the seller sets the boxes while
// packing. Saving again replaces the details, so any printed labels show the
// wrong weight or size: they're all cancelled and must be printed again.
// A box removed after its label was printed is kept as CANCELLED, so its
// tracking number never comes to mean anything else.
packagesRouter.put('/dispatch/orders/:id/packages', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    const { packages: input } = packagesInputSchema.parse(req.body);
    const order = await loadOrderForSeller(String(req.params.id), req.user!);
    if (order.status !== 'PACKING') throw new HttpError(409, `Packages can only be changed while packing (status: ${order.status.replaceAll('_', ' ')})`);
    const seqs = input.map((p) => p.sequence).filter((s): s is number => s !== undefined);
    if (new Set(seqs).size !== seqs.length) throw new HttpError(400, 'Each package once');

    await prisma.$transaction(async (tx) => {
      const shipment = await ensureShipmentNumber(tx, order);
      const existing = await tx.orderPackage.findMany({ where: { orderId: order.id } });
      const bySeq = new Map(existing.map((p) => [p.sequence, p]));
      for (const s of seqs) {
        if (!bySeq.has(s) || bySeq.get(s)!.status === 'CANCELLED') throw new HttpError(400, `There's no package ${s} to change`);
      }
      let next = existing.reduce((m, p) => Math.max(m, p.sequence), 0);
      const kept = new Set<number>();
      for (const p of input) {
        const reset = { status: 'PREPARING' as const, labelCodeHash: null, labelGeneratedAt: null, exceptionReason: null, exceptionNote: null, exceptionAt: null };
        if (p.sequence !== undefined) {
          const was = bySeq.get(p.sequence)!;
          kept.add(p.sequence);
          // A changed box needs a new label: the version moves on, the old code dies.
          await tx.orderPackage.update({ where: { id: was.id }, data: { ...packageData(p), ...reset, labelVersion: was.labelCodeHash ? was.labelVersion + 1 : was.labelVersion } });
        } else {
          next += 1;
          await tx.orderPackage.create({ data: { orderId: order.id, sequence: next, trackingNumber: trackingNumberOf(shipment, next), ...packageData(p) } });
        }
      }
      for (const was of existing) {
        if (kept.has(was.sequence) || was.status === 'CANCELLED') continue;
        if (was.labelVersion > 0 || was.labelCodeHash) {
          await tx.orderPackage.update({ where: { id: was.id }, data: { status: 'CANCELLED', cancelledReason: 'Removed by the seller while packing', labelCodeHash: null } });
        } else {
          await tx.orderPackage.delete({ where: { id: was.id } });
        }
      }

      const all = await tx.orderPackage.findMany({ where: { orderId: order.id } });
      const packed = packedSummary(all);
      const excess = quoteExcess(order, packed);
      const longest = packed.longestSideIn && (order.packageLongestSideIn === null || packed.longestSideIn.greaterThan(order.packageLongestSideIn.toString())) ? packed.longestSideIn.toString() : undefined;
      await tx.order.update({
        where: { id: order.id },
        data: {
          packedWeightLb: packed.weightLb.toString(),
          packagesExceedQuote: Boolean(excess),
          // A new excess needs a new approval.
          ...(excess && !order.packagesExceedQuote && { packageOverrideAt: null, packageOverrideBy: null, packageOverrideReason: null }),
          ...(longest && { packageLongestSideIn: longest }),
          ...(packed.refrigerated && { needsRefrigeration: true }),
          labelsAttachedAt: null,
          labelsAttachedBy: null,
        },
      });
      if (excess) {
        await recordAuditEvent(req, { action: 'shipment.exceeds_quote', targetType: 'Order', targetId: order.id, metadata: { reason: excess } }, tx);
      }
    });

    const updated = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    emitPackages(updated);
    res.json(await shipmentView(updated, req.user!.role === UserRole.ADMIN ? 'ADMIN' : updated.shopId ? 'SHOP' : 'WAREHOUSE'));
  } catch (err) {
    next(err);
  }
});

/** What a printed label shows. No prices, no phone numbers. */
async function labelsFor(order: Order) {
  const [packages, seller, customer] = await Promise.all([
    prisma.orderPackage.findMany({ where: { orderId: order.id, labelCodeHash: { not: null } }, ...byPlace }),
    order.shopId
      ? prisma.shop.findUnique({ where: { id: order.shopId }, select: { shopName: true, addressLine: true, parish: true } }).then((x) => x && { name: x.shopName, addressLine: x.addressLine, town: null, parish: x.parish })
      : prisma.warehouse.findUnique({ where: { id: order.warehouseId! }, select: { name: true, addressLine: true, town: true, parish: true } }),
    prisma.user.findUnique({ where: { id: order.customerId }, select: { fullName: true } }),
  ]);
  const total = await prisma.orderPackage.count({ where: { orderId: order.id, status: { not: 'CANCELLED' } } });
  return {
    shipmentNumber: order.shipmentNumber,
    deliveryMethod: order.deliveryMethod,
    isExpress: order.isExpress,
    packageCount: total,
    from: seller ? { name: seller.name, address: [seller.addressLine, seller.town].filter(Boolean).join(', '), parish: seller.parish } : null,
    to: { name: customer?.fullName ?? '', address: order.deliveryAddress, parish: order.deliveryParish },
    labels: packages.map((p) => ({
      packageId: p.id,
      trackingNumber: p.trackingNumber,
      sequence: p.sequence,
      code: labelCodeOf(p),
      labelVersion: p.labelVersion,
      packageType: p.packageType,
      weightLb: Number(p.weightLb),
      lengthIn: p.lengthIn === null ? null : Number(p.lengthIn),
      widthIn: p.widthIn === null ? null : Number(p.widthIn),
      heightIn: p.heightIn === null ? null : Number(p.heightIn),
      isFragile: p.isFragile,
      isPerishable: p.isPerishable,
      needsRefrigeration: p.needsRefrigeration,
      handlingNote: p.handlingNote,
    })),
  };
}

const LABEL_STATUSES = ['PACKING', 'READY_FOR_PICKUP'];

// POST /api/dispatch/orders/:id/labels — prints the labels: gives every
// package without one its label, then returns them all to print (the same
// label each time; only "replace" changes one).
packagesRouter.post('/dispatch/orders/:id/labels', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    const order = await loadOrderForSeller(String(req.params.id), req.user!);
    if (!LABEL_STATUSES.includes(order.status)) throw new HttpError(409, `Labels can't be printed now (status: ${order.status.replaceAll('_', ' ')})`);
    const packages = (await prisma.orderPackage.findMany({ where: { orderId: order.id } })).filter(isActive);
    if (packages.length === 0) throw new HttpError(409, 'Set up the packages first');
    const noWeight = packages.filter((p) => !(Number(p.weightLb) > 0)).map((p) => p.trackingNumber);
    if (noWeight.length) throw new HttpError(409, `Enter the weight of every package first: ${noWeight.join(', ')}`);

    await prisma.$transaction(async (tx) => {
      for (const p of packages.filter((x) => !x.labelCodeHash && x.status === 'PREPARING')) {
        const version = p.labelVersion + 1;
        await tx.orderPackage.update({
          where: { id: p.id },
          data: { labelVersion: version, labelCodeHash: hashLabelCode(labelCodeOf({ id: p.id, labelVersion: version })), labelGeneratedAt: new Date(), status: 'LABEL_GENERATED' },
        });
      }
    });
    res.json(await labelsFor(order));
  } catch (err) {
    next(err);
  }
});

/** A package and its order, for a seller acting on it. */
async function loadPackageForSeller(packageId: string, user: AuthTokenPayload) {
  if (!/^[0-9a-f-]{36}$/i.test(packageId)) throw new HttpError(404, 'Package not found');
  const pkg = await prisma.orderPackage.findUnique({ where: { id: packageId } });
  if (!pkg) throw new HttpError(404, 'Package not found');
  const order = await loadOrderForSeller(pkg.orderId, user);
  return { pkg, order };
}

const reasonSchema = z.object({ reason: z.string().trim().min(3, 'Say why').max(300) });
const REPLACEABLE = ['LABEL_GENERATED', 'READY_FOR_PICKUP', 'EXCEPTION'];

// POST /api/dispatch/packages/:id/replace-label — a damaged or wrong label:
// a new code, and the old label stops scanning. A package held for a bad
// label goes back to waiting for pickup.
packagesRouter.post('/dispatch/packages/:id/replace-label', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    const { reason } = reasonSchema.parse(req.body ?? {});
    const { pkg, order } = await loadPackageForSeller(String(req.params.id), req.user!);
    if (!REPLACEABLE.includes(pkg.status) || !LABEL_STATUSES.includes(order.status)) {
      throw new HttpError(409, `This package's label can't be replaced now (${pkg.status.replaceAll('_', ' ').toLowerCase()})`);
    }
    const version = pkg.labelVersion + 1;
    await prisma.$transaction(async (tx) => {
      await tx.orderPackage.update({
        where: { id: pkg.id },
        data: {
          labelVersion: version,
          labelCodeHash: hashLabelCode(labelCodeOf({ id: pkg.id, labelVersion: version })),
          labelGeneratedAt: new Date(),
          ...(pkg.status === 'EXCEPTION' && { status: order.status === 'READY_FOR_PICKUP' ? 'READY_FOR_PICKUP' : 'LABEL_GENERATED', exceptionReason: null, exceptionNote: null, exceptionAt: null }),
        },
      });
      await recordAuditEvent(req, { action: 'package.label_replaced', targetType: 'OrderPackage', targetId: pkg.id, metadata: { trackingNumber: pkg.trackingNumber, reason, previousVersion: pkg.labelVersion, newVersion: version } }, tx);
      await logTrackingEvent(tx, order.id, order.status, { note: `New label for package ${pkg.trackingNumber}: ${reason}`, postedBy: req.user!.sub });
    });
    emitPackages(order);
    const all = await labelsFor(order);
    res.json({ ...all, labels: all.labels.filter((l) => l.packageId === pkg.id) });
  } catch (err) {
    next(err);
  }
});

const attachedSchema = z.object({ confirmed: z.literal(true, { message: 'Confirm every label is attached to its package' }) });

// POST /api/dispatch/orders/:id/labels-attached — the seller confirms every
// label is on its box; needed before an IsleDash order can be marked ready.
packagesRouter.post('/dispatch/orders/:id/labels-attached', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    attachedSchema.parse(req.body ?? {});
    const order = await loadOrderForSeller(String(req.params.id), req.user!);
    if (order.status !== 'PACKING') throw new HttpError(409, `This order isn't being packed (status: ${order.status.replaceAll('_', ' ')})`);
    const packages = await prisma.orderPackage.findMany({ where: { orderId: order.id } });
    if (!packages.some(isActive)) throw new HttpError(409, 'Set up the packages first');
    assertAll(packages, ['LABEL_GENERATED'], 'Print these labels first');
    const updated = await prisma.order.update({ where: { id: order.id }, data: { labelsAttachedAt: new Date(), labelsAttachedBy: req.user!.sub } });
    emitPackages(updated);
    res.json({ labelsAttachedAt: updated.labelsAttachedAt });
  } catch (err) {
    next(err);
  }
});

const exceptionSchema = z.object({
  reason: z.enum(['MISSING', 'DAMAGED', 'WRONG_LABEL', 'REFUSED', 'WRONG_WEIGHT', 'WRONG_SIZE', 'OTHER']),
  note: z.string().trim().max(500).optional(),
});
const EXCEPTION_FROM = ['LABEL_GENERATED', 'READY_FOR_PICKUP', 'PICKUP_SCAN_VERIFIED'];
const EXCEPTION_LABELS = {
  MISSING: 'missing',
  DAMAGED: 'damaged',
  WRONG_LABEL: 'wrong or unreadable label',
  REFUSED: 'refused by the driver',
  WRONG_WEIGHT: 'weight doesn’t match',
  WRONG_SIZE: 'size doesn’t match',
  OTHER: 'problem',
} as const;

// POST /api/dispatch/packages/:id/exception — at pickup, the assigned driver
// (or the seller) reports a package missing, damaged, mislabelled or not as
// described. It holds the pickup until the seller fixes it (new label, or
// new measurements) or an admin cancels that package.
packagesRouter.post('/dispatch/packages/:id/exception', requireAuth, requireRole(UserRole.DRIVER, ...SELLER_ROLES), async (req, res, next) => {
  try {
    const { reason, note } = exceptionSchema.parse(req.body ?? {});
    const packageId = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(packageId)) throw new HttpError(404, 'Package not found');
    const pkg = await prisma.orderPackage.findUnique({ where: { id: packageId }, include: { order: true } });
    if (!pkg) throw new HttpError(404, 'Package not found');
    if (req.user!.role === UserRole.DRIVER) {
      if (pkg.order.driverId !== req.user!.sub) throw new HttpError(404, 'Package not found');
    } else {
      await loadOrderForSeller(pkg.orderId, req.user!);
    }
    if (!EXCEPTION_FROM.includes(pkg.status)) throw new HttpError(409, `This package can't be held now (${pkg.status.replaceAll('_', ' ').toLowerCase()})`);

    await prisma.$transaction(async (tx) => {
      await tx.orderPackage.update({ where: { id: pkg.id }, data: { status: 'EXCEPTION', exceptionReason: reason, exceptionNote: note || null, exceptionAt: new Date() } });
      await logTrackingEvent(tx, pkg.orderId, pkg.order.status, { note: `Package ${pkg.trackingNumber} held: ${EXCEPTION_LABELS[reason]}${note ? ` — ${note}` : ''}`, postedBy: req.user!.sub });
      await recordAuditEvent(req, { action: 'package.exception', targetType: 'OrderPackage', targetId: pkg.id, metadata: { trackingNumber: pkg.trackingNumber, reason, note: note ?? null, previousStatus: pkg.status } }, tx);
    });
    emitPackages(pkg.order, { trackingNumber: pkg.trackingNumber, exception: reason });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/dispatch/packages/:id/resolve — the seller has dealt with a held
// package (found it, repacked it): it waits for pickup again.
packagesRouter.post('/dispatch/packages/:id/resolve', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    const { reason } = reasonSchema.parse(req.body ?? {});
    const { pkg, order } = await loadPackageForSeller(String(req.params.id), req.user!);
    if (pkg.status !== 'EXCEPTION') throw new HttpError(409, 'This package isn’t held');
    await prisma.$transaction(async (tx) => {
      await tx.orderPackage.update({
        where: { id: pkg.id },
        data: { status: order.status === 'READY_FOR_PICKUP' ? 'READY_FOR_PICKUP' : 'LABEL_GENERATED', exceptionReason: null, exceptionNote: null, exceptionAt: null },
      });
      await logTrackingEvent(tx, order.id, order.status, { note: `Package ${pkg.trackingNumber} sorted: ${reason}`, postedBy: req.user!.sub });
      await recordAuditEvent(req, { action: 'package.exception_resolved', targetType: 'OrderPackage', targetId: pkg.id, metadata: { trackingNumber: pkg.trackingNumber, reason, previousReason: pkg.exceptionReason } }, tx);
    });
    emitPackages(order);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ─── Driver scanning ──────────────────────────────────────────────────────

const scanSchema = z.object({
  code: labelCodeSchema,
  // The phone's own id for this scan, so a retry doesn't count twice.
  clientEventId: z.string().trim().min(8).max(100).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  scannedAt: z.coerce.date().optional(),
});

/** The driver's view of an order they hold: who, where, what — not the money split. */
async function driverOrderView(orderId: string) {
  const full = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      customer: { select: { fullName: true, phoneNumber: true } },
      storeListing: { select: { masterProduct: { select: { title: true } } } },
      shopProduct: { select: { title: true } },
      items: ITEMS_IN_ORDER,
    },
  });
  const { customer, storeListing, shopProduct, items, ...order } = full;
  return { ...toOrderDto(order, 'DRIVER'), customer, storeListing, shopProduct, items: items.map(toItemView) };
}

interface ScanOutcome {
  status: number;
  body: Record<string, unknown>;
  record: { packageId: string | null; orderId: string | null; scanType: PackageScanType | null; result: 'ACCEPTED' | 'DUPLICATE' | 'REJECTED'; reason: string | null };
}

const reject = (status: number, message: string, pkg?: OrderPackage | null, scanType: PackageScanType | null = null): ScanOutcome => ({
  status,
  body: { error: message },
  record: { packageId: pkg?.id ?? null, orderId: pkg?.orderId ?? null, scanType, result: 'REJECTED', reason: message },
});

/**
 * One package scan. Whether it's a pickup or a delivery scan follows from
 * where the package is: waiting at the seller, it's pickup; in the driver's
 * hands, it's delivery. A scan only verifies the package — the driver then
 * confirms the pickup, or completes the delivery, once every package is in.
 */
async function scanPackage(driverId: string, code: string): Promise<ScanOutcome> {
  const pkg = await prisma.orderPackage.findUnique({ where: { labelCodeHash: hashLabelCode(code) }, include: { order: true } });
  // Unknown, replaced and cancelled labels all look the same from outside.
  if (!pkg || pkg.status === 'CANCELLED') return reject(403, 'This label isn’t valid — it may have been replaced. Ask the seller for the current label.');
  const { order } = pkg;
  if (order.deliveryMethod !== 'ISLEDASH') return reject(409, 'This package isn’t going out with IsleDash', pkg);
  if (order.driverId && order.driverId !== driverId) return reject(403, 'Another driver has this delivery', pkg);
  if (pkg.status === 'EXCEPTION') return reject(409, `This package is held (${EXCEPTION_LABELS[pkg.exceptionReason ?? 'OTHER']}) — the seller has to sort it first`, pkg);

  const progress = async (done: string[]) => {
    const all = (await prisma.orderPackage.findMany({ where: { orderId: order.id } })).filter(isActive);
    return { total: all.length, scanned: all.filter((p) => done.includes(p.status)).length };
  };
  const ok = async (scanType: PackageScanType, result: 'ACCEPTED' | 'DUPLICATE', done: string[]): Promise<ScanOutcome> => ({
    status: 200,
    body: {
      result,
      scanType,
      package: { id: pkg.id, trackingNumber: pkg.trackingNumber, sequence: pkg.sequence },
      shipmentNumber: order.shipmentNumber,
      progress: await progress(done),
      order: await driverOrderView(order.id),
    },
    record: { packageId: pkg.id, orderId: order.id, scanType, result, reason: null },
  });

  // ── Pickup ──
  if (order.status === 'READY_FOR_PICKUP') {
    if (pkg.status === 'PICKUP_SCAN_VERIFIED') return ok('PICKUP', 'DUPLICATE', ['PICKUP_SCAN_VERIFIED']);
    if (pkg.status !== 'READY_FOR_PICKUP') return reject(409, `This package isn't ready for pickup (${pkg.status.replaceAll('_', ' ').toLowerCase()})`, pkg, 'PICKUP');
    if (!order.driverId) {
      // Nobody has the job: the first eligible driver to scan a box takes it.
      if (!(await isAcceptedByOrderSeller(driverId, order))) {
        return reject(403, "You aren't one of this business's accepted drivers — apply to deliver for them first", pkg, 'PICKUP');
      }
      const problem = await driverFitProblem(driverId, needsOfOrder(order));
      if (problem) return reject(409, `Your vehicle can't take this delivery: ${problem}`, pkg, 'PICKUP');
      const claimed = await claimJobForDriver(getSocketServer(), order.id, driverId, `Driver at the pickup — scanning package ${pkg.trackingNumber}`, { pickedUp: false });
      if (!claimed) return reject(409, 'Another driver just took this delivery', pkg, 'PICKUP');
    }
    const moved = await prisma.orderPackage.updateMany({ where: { id: pkg.id, status: 'READY_FOR_PICKUP' }, data: { status: 'PICKUP_SCAN_VERIFIED' } });
    return ok('PICKUP', moved.count ? 'ACCEPTED' : 'DUPLICATE', ['PICKUP_SCAN_VERIFIED']);
  }

  // ── Delivery ──
  if (order.status === 'PICKED_UP' && order.driverId === driverId) {
    if (pkg.status === 'DELIVERY_SCAN_VERIFIED') return ok('DELIVERY', 'DUPLICATE', ['DELIVERY_SCAN_VERIFIED']);
    // One customer at a time: a delivery started at someone else's door
    // (a package scanned there, or their code taken) is finished first.
    const started = await prisma.order.findFirst({
      where: {
        driverId,
        status: 'PICKED_UP',
        id: { not: order.id },
        customerId: { not: order.customerId },
        OR: [{ packages: { some: { status: 'DELIVERY_SCAN_VERIFIED' } } }, { deliveryCodeVerifiedAt: { not: null } }],
      },
      select: { customer: { select: { fullName: true } } },
    });
    if (started) return reject(409, `Finish the delivery to ${started.customer.fullName} before starting another one`, pkg, 'DELIVERY');
    if (pkg.status !== 'PICKED_UP') return reject(409, `This package wasn't picked up (${pkg.status.replaceAll('_', ' ').toLowerCase()})`, pkg, 'DELIVERY');
    const moved = await prisma.orderPackage.updateMany({ where: { id: pkg.id, status: 'PICKED_UP' }, data: { status: 'DELIVERY_SCAN_VERIFIED' } });
    return ok('DELIVERY', moved.count ? 'ACCEPTED' : 'DUPLICATE', ['DELIVERY_SCAN_VERIFIED']);
  }

  return reject(409, `This package can't be scanned now (order ${order.status.replaceAll('_', ' ').toLowerCase()})`, pkg);
}

// POST /api/dispatch/scan — a driver scans one package's label. Every scan
// is recorded, rejected ones too. A retried scan with the same
// clientEventId gets the first answer back without counting again.
packagesRouter.post('/dispatch/scan', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const input = scanSchema.parse(req.body ?? {});
    if (!(await mayScan(req.user!))) throw new HttpError(403, 'Your driver account is not approved for deliveries yet');
    const { status, body } = await performScan(req.user!.sub, input);
    res.status(status).json(body);
  } catch (err) {
    next(err);
  }
});

/**
 * Whether a driver may scan: an approved driver, or a suspended one with a
 * delivery already in hand — suspension stops new work, it doesn't strand a
 * customer's parcel (Admin → Deliveries).
 */
export async function mayScan(user: AuthTokenPayload) {
  if (await isEligibleDriver(user)) return true;
  return (await prisma.order.count({ where: { driverId: user.sub, status: 'PICKED_UP' } })) > 0;
}

export type ScanInput = z.infer<typeof scanSchema>;
export { scanSchema };

/**
 * One package scan, recorded — the scan endpoint and the app's offline sync
 * (modules/driverApi) both come through here. A scan already recorded under
 * the same clientEventId gets its first answer back.
 */
export async function performScan(driverId: string, input: ScanInput): Promise<{ status: number; body: Record<string, unknown> }> {
  {
    if (input.clientEventId) {
      const earlier = await prisma.packageScanEvent.findUnique({ where: { actorId_clientEventId: { actorId: driverId, clientEventId: input.clientEventId } } });
      if (earlier) {
        if (earlier.result === 'REJECTED') return { status: 409, body: { error: earlier.reason ?? 'This scan was rejected', replayed: true } };
        const pkg = earlier.packageId ? await prisma.orderPackage.findUnique({ where: { id: earlier.packageId } }) : null;
        return { status: 200, body: { result: earlier.result, scanType: earlier.scanType, replayed: true, package: pkg && { id: pkg.id, trackingNumber: pkg.trackingNumber, sequence: pkg.sequence } } };
      }
    }

    const outcome = await scanPackage(driverId, input.code);
    try {
      await prisma.packageScanEvent.create({
        data: {
          ...outcome.record,
          actorId: driverId,
          clientEventId: input.clientEventId ?? null,
          latitude: input.latitude ?? null,
          longitude: input.longitude ?? null,
          clientScannedAt: input.scannedAt ?? null,
        },
      });
    } catch (err) {
      // The same clientEventId raced in twice: the other request recorded it.
      if ((err as { code?: string }).code !== 'P2002') throw err;
    }
    if (outcome.record.orderId && outcome.record.result === 'ACCEPTED') {
      const order = await prisma.order.findUniqueOrThrow({ where: { id: outcome.record.orderId } });
      emitPackages(order, { trackingNumber: (outcome.body.package as { trackingNumber: string }).trackingNumber, scanType: outcome.record.scanType });
    }
    return { status: outcome.status, body: outcome.body };
  }
}

// POST /api/dispatch/orders/:id/confirm-pickup — once every package is
// scanned, the driver confirms they have them: packages and order PICKED_UP.
// A held package blocks this until it's sorted or an admin cancels it; no
// box is ever marked collected without its own scan.
packagesRouter.post('/dispatch/orders/:id/confirm-pickup', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const orderId = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new HttpError(404, 'Order not found');
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order || order.driverId !== req.user!.sub) throw new HttpError(404, 'Order not found');
    const packages = await prisma.orderPackage.findMany({ where: { orderId } });
    if (order.status === 'PICKED_UP') return res.json(await driverOrderView(orderId));
    if (order.status !== 'READY_FOR_PICKUP') throw new HttpError(409, `This order can't be picked up (status: ${order.status.replaceAll('_', ' ')})`);
    if (!packages.some(isActive)) throw new HttpError(409, 'This order has no packages to scan');
    assertAll(packages, ['PICKUP_SCAN_VERIFIED'], 'Scan every package first — not yet scanned');

    const count = packages.filter(isActive).length;
    await prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({ where: { id: orderId, driverId: req.user!.sub, status: 'READY_FOR_PICKUP' }, data: { status: 'PICKED_UP' } });
      if (moved.count === 0) throw new HttpError(409, 'This order was just picked up');
      await movePackages(tx, orderId, ['PICKUP_SCAN_VERIFIED'], 'PICKED_UP', { pickedUpAt: new Date() });
      // The customer's delivery code, asked for at the door (lib/deliveryCode.ts).
      await issueDeliveryCode(tx, orderId);
      await logTrackingEvent(tx, orderId, 'PICKED_UP', { note: `Picked up — ${count} ${count === 1 ? 'package' : 'packages'} scanned`, postedBy: req.user!.sub });
    });

    const io = getSocketServer();
    io.to(sellerRoom(order)).emit('ORDER_PICKED_UP', { orderId, driverId: req.user!.sub, packages: count });
    emitPackages(order);
    await sendDeliveryCode(orderId).catch((err) => console.error('[delivery-code]', (err as Error).message));
    res.json(await driverOrderView(orderId));
  } catch (err) {
    next(err);
  }
});

// ─── Admin ────────────────────────────────────────────────────────────────

const adminReasonSchema = z.object({ reason: z.string().trim().min(5, 'Give the reason (at least 5 characters)').max(500) });

// POST /api/admin/orders/:id/packages/approve — lets an order whose packages
// came out bigger or heavier than quoted go out anyway, with the reason on
// record. Who pays any difference is settled outside this (the customer is
// never charged more automatically).
packagesRouter.post('/admin/orders/:id/packages/approve', requireAuth, requireRole(UserRole.ADMIN), async (req, res, next) => {
  try {
    const { reason } = adminReasonSchema.parse(req.body ?? {});
    const { order } = await assertOrderAccess(String(req.params.id), req.user!);
    if (!order.packagesExceedQuote) throw new HttpError(409, 'This order’s packages are within the quote');
    if (order.packageOverrideAt) throw new HttpError(409, 'Already approved');
    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.order.update({ where: { id: order.id }, data: { packageOverrideAt: new Date(), packageOverrideBy: req.user!.sub, packageOverrideReason: reason } });
      await recordAuditEvent(req, {
        action: 'shipment.package_override_approved',
        targetType: 'Order',
        targetId: order.id,
        metadata: { reason, packedWeightLb: order.packedWeightLb?.toString() ?? null, quotedWeightLb: order.deliveryWeightLb?.toString() ?? null },
      }, tx);
      return u;
    });
    emitPackages(updated);
    res.json(await shipmentView(updated, 'ADMIN'));
  } catch (err) {
    next(err);
  }
});

const CANCELLABLE = ['PREPARING', 'LABEL_GENERATED', 'READY_FOR_PICKUP', 'PICKUP_SCAN_VERIFIED', 'EXCEPTION'];

// POST /api/admin/packages/:id/cancel — takes a package out of the shipment
// before pickup (lost, never existed, sent another way), so the rest can go:
// the approved route to a partial pickup. Its label stops scanning.
packagesRouter.post('/admin/packages/:id/cancel', requireAuth, requireRole(UserRole.ADMIN), async (req, res, next) => {
  try {
    const { reason } = adminReasonSchema.parse(req.body ?? {});
    const packageId = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(packageId)) throw new HttpError(404, 'Package not found');
    const pkg = await prisma.orderPackage.findUnique({ where: { id: packageId }, include: { order: true } });
    if (!pkg) throw new HttpError(404, 'Package not found');
    if (!CANCELLABLE.includes(pkg.status)) throw new HttpError(409, `This package can't be cancelled (${pkg.status.replaceAll('_', ' ').toLowerCase()})`);
    const others = await prisma.orderPackage.count({ where: { orderId: pkg.orderId, id: { not: pkg.id }, status: { not: 'CANCELLED' } } });
    if (others === 0) throw new HttpError(409, 'This is the shipment’s only package — cancel or refund the order instead');
    await prisma.$transaction(async (tx) => {
      await tx.orderPackage.update({ where: { id: pkg.id }, data: { status: 'CANCELLED', cancelledReason: reason, labelCodeHash: null } });
      await logTrackingEvent(tx, pkg.orderId, pkg.order.status, { note: `Package ${pkg.trackingNumber} taken out of the shipment by IsleVendor: ${reason}`, postedBy: req.user!.sub });
      await recordAuditEvent(req, { action: 'package.cancelled', targetType: 'OrderPackage', targetId: pkg.id, metadata: { trackingNumber: pkg.trackingNumber, reason, previousStatus: pkg.status, newStatus: 'CANCELLED' } }, tx);
    });
    emitPackages(pkg.order);
    res.json(await shipmentView(pkg.order, 'ADMIN'));
  } catch (err) {
    next(err);
  }
});

// ─── At the door: the code, then one signature ───────────────────────────

/** An order the signed-in driver is delivering, every package scanned at the door. */
async function orderAtDoor(orderId: string, driverId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new HttpError(404, 'Order not found');
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.driverId !== driverId) throw new HttpError(404, 'Order not found');
  if (order.status !== 'PICKED_UP') throw new HttpError(409, `This order isn't out for delivery (status: ${order.status.replaceAll('_', ' ')})`);
  const packages = await prisma.orderPackage.findMany({ where: { orderId } });
  if (!packages.some(isActive)) throw new HttpError(409, 'This order has no packages — finish it with a photo instead');
  assertAll(packages, ['DELIVERY_SCAN_VERIFIED'], 'Scan every package at the door first — not yet scanned');
  if (order.deliveryCodeVersion === 0) throw new HttpError(409, 'This order has no delivery code — contact IsleVendor');
  return { order, packages: packages.filter(isActive) };
}

const verifyCodeSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'The code is 6 digits') });

// POST /api/dispatch/orders/:id/verify-code — the driver types in the code
// the customer gives them. Five wrong tries lock it until the vendor (or
// IsleVendor) resets it; every miss is counted in one atomic step, so tries can't race past it.
packagesRouter.post('/dispatch/orders/:id/verify-code', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const { code } = verifyCodeSchema.parse(req.body ?? {});
    const { order } = await orderAtDoor(String(req.params.id), req.user!.sub);
    if (order.deliveryCodeVerifiedAt) return res.json({ verified: true });
    if (order.deliveryCodeLockedAt) throw new HttpError(423, lockedMessage(await vendorContact(order)));

    if (codeMatches(order, code)) {
      await prisma.$transaction(async (tx) => {
        await tx.order.updateMany({ where: { id: order.id, deliveryCodeVerifiedAt: null }, data: { deliveryCodeVerifiedAt: new Date() } });
        await logTrackingEvent(tx, order.id, 'PICKED_UP', { note: 'At the door — delivery code checked', postedBy: req.user!.sub });
      });
      return res.json({ verified: true });
    }

    const missed = await prisma.order.updateMany({
      where: { id: order.id, deliveryCodeAttempts: { lt: MAX_CODE_ATTEMPTS }, deliveryCodeLockedAt: null },
      data: { deliveryCodeAttempts: { increment: 1 } },
    });
    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    if (!missed.count || after.deliveryCodeAttempts >= MAX_CODE_ATTEMPTS) {
      if (!after.deliveryCodeLockedAt) {
        await prisma.$transaction(async (tx) => {
          await tx.order.update({ where: { id: order.id }, data: { deliveryCodeLockedAt: new Date() } });
          await logTrackingEvent(tx, order.id, 'PICKED_UP', { note: 'Delivery code locked after too many wrong tries', postedBy: req.user!.sub });
          await recordAuditEvent(req, { action: 'delivery.code_locked', targetType: 'Order', targetId: order.id, metadata: { attempts: after.deliveryCodeAttempts } }, tx);
        });
        emitPackages(order, { codeLocked: true });
      }
      throw new HttpError(423, lockedMessage(await vendorContact(order)));
    }
    const left = MAX_CODE_ATTEMPTS - after.deliveryCodeAttempts;
    throw new HttpError(400, `That code isn't right — ${left} ${left === 1 ? 'try' : 'tries'} left`);
  } catch (err) {
    next(err);
  }
});

export const DELIVERY_STATEMENT_VERSION = '2026-12-02';
export const deliveryStatement = (count: number, shipment: string | null) =>
  `I received ${count} ${count === 1 ? 'package' : 'packages'}${shipment ? ` for shipment ${shipment}` : ''} from IsleDash.`;

const MAX_SIGNATURE_BYTES = 250_000;
// The IsleDash app sends the pen strokes instead of a picture: each stroke a
// list of [x, y] points on a width × height pad. The server draws them as an
// SVG — only numbers go in, so nothing else can end up in the image.
const strokesSchema = z.object({
  width: z.number().positive().max(4000),
  height: z.number().positive().max(4000),
  strokes: z
    .array(z.array(z.tuple([z.number().min(-10).max(4010), z.number().min(-10).max(4010)])).min(1).max(5000))
    .min(1, 'The signature is empty — ask them to sign')
    .max(200),
});

/** A signature's strokes as a small SVG image (lines only). */
export function signatureSvg({ width, height, strokes }: z.infer<typeof strokesSchema>): Buffer {
  const r = (n: number) => Math.round(n * 10) / 10;
  const paths = strokes
    .map((s) => (s.length === 1 ? `M${r(s[0][0])} ${r(s[0][1])}h0.1` : `M${s.map(([x, y]) => `${r(x)} ${r(y)}`).join('L')}`))
    .map((d) => `<path d="${d}"/>`)
    .join('');
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r(width)} ${r(height)}" width="${r(width)}" height="${r(height)}"><rect width="100%" height="100%" fill="#fff"/><g fill="none" stroke="#0f172a" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">${paths}</g></svg>`,
  );
}

const completeSchema = z.object({
  // Who took it: the customer, or someone they gave the code to.
  receivedByCustomer: z.boolean(),
  recipientName: z.string().trim().min(2, 'Enter the name of the person receiving it').max(120).optional(),
  // A PNG of the signature pad, as a data URL (the website) — or the pen
  // strokes (the app). One or the other.
  signature: z.string().regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/, 'The signature must be a PNG image').optional(),
  signatureStrokes: strokesSchema.optional(),
  // How many points the pad recorded: an untouched pad has none.
  signaturePoints: z.number().int().min(10, 'The signature is empty — ask them to sign').max(100_000),
  statementVersion: z.literal(DELIVERY_STATEMENT_VERSION, { message: 'Reload the page — the delivery statement changed' }),
  confirmed: z.literal(true, { message: 'The recipient has to confirm they received the packages' }),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
});

// POST /api/dispatch/orders/:id/complete-delivery — after the code, the
// recipient signs once for every package. One transaction, once: packages
// and order DELIVERED, the proof recorded, the driver's earnings released.
packagesRouter.post('/dispatch/orders/:id/complete-delivery', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const input = completeSchema.parse(req.body ?? {});
    const { order, packages } = await orderAtDoor(String(req.params.id), req.user!.sub);
    if (!order.deliveryCodeVerifiedAt) throw new HttpError(409, 'Check the customer’s delivery code first');

    let png: Buffer;
    if (input.signatureStrokes) {
      if (input.signatureStrokes.strokes.reduce((n, s) => n + s.length, 0) < 10) throw new HttpError(400, 'The signature is empty — ask them to sign');
      png = signatureSvg(input.signatureStrokes);
    } else if (input.signature) {
      png = Buffer.from(input.signature.slice(input.signature.indexOf(',') + 1), 'base64');
      if (png.length < 200 || png.length > MAX_SIGNATURE_BYTES || !png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        throw new HttpError(400, 'The signature image isn’t valid — ask them to sign again');
      }
    } else {
      throw new HttpError(400, 'The recipient has to sign');
    }
    if (png.length > MAX_SIGNATURE_BYTES) throw new HttpError(400, 'The signature is too detailed — clear it and sign again');
    const customer = await prisma.user.findUniqueOrThrow({ where: { id: order.customerId }, select: { fullName: true } });
    const recipientName = input.receivedByCustomer ? customer.fullName : input.recipientName;
    if (!recipientName) throw new HttpError(400, 'Enter the name of the person receiving it');
    const sha = crypto.createHash('sha256').update(png).digest('hex');
    if (await prisma.deliveryProof.findUnique({ where: { signatureSha256: sha } })) {
      throw new HttpError(409, 'This signature was already used for another delivery — ask them to sign again');
    }

    const now = new Date();
    const proof = await prisma.$transaction(async (tx) => {
      const delivered = await tx.order.updateMany({ where: { id: order.id, driverId: req.user!.sub, status: 'PICKED_UP' }, data: { status: 'DELIVERED', deliveredAt: now } });
      if (delivered.count === 0) throw new HttpError(409, 'This delivery was just completed');
      await movePackages(tx, order.id, ['DELIVERY_SCAN_VERIFIED'], 'DELIVERED', { deliveredAt: now });
      const p = await tx.deliveryProof.create({
        data: {
          orderId: order.id,
          receiptNumber: `POD-${order.shipmentNumber ?? order.id.slice(0, 8).toUpperCase()}`,
          driverId: req.user!.sub,
          recipientName,
          receivedByCustomer: input.receivedByCustomer,
          codeVerified: true,
          packageCount: packages.length,
          statementVersion: input.statementVersion,
          statement: deliveryStatement(packages.length, order.shipmentNumber),
          signaturePng: new Uint8Array(png),
          signatureSha256: sha,
          signaturePoints: input.signaturePoints,
          latitude: input.latitude ?? null,
          longitude: input.longitude ?? null,
          signedAt: now,
        },
      });
      const who = input.receivedByCustomer ? 'the customer' : `${recipientName} for the customer`;
      await logTrackingEvent(tx, order.id, 'DELIVERED', { note: `Delivered — code checked, signed by ${who}`, postedBy: req.user!.sub });
      await releaseEscrowForOrder(tx, order.id);
      return p;
    });

    const io = getSocketServer();
    io.to(sellerRoom(order)).emit('ORDER_DELIVERED', { orderId: order.id, deliveredAt: now, receiptNumber: proof.receiptNumber });
    io.to(userRoom(order.customerId)).emit('ORDER_DELIVERED', { orderId: order.id });
    emitPackages(order);
    res.json({ delivered: true, receiptNumber: proof.receiptNumber });
  } catch (err) {
    next(err);
  }
});

// GET /api/dispatch/orders/:id/proof-of-delivery — the receipt, for anyone
// on the order. The recipient's name only for the customer, the seller and
// admins; never a phone number, address or ID.
packagesRouter.get('/dispatch/orders/:id/proof-of-delivery', requireAuth, async (req, res, next) => {
  try {
    const { order, access } = await assertOrderAccess(String(req.params.id), req.user!);
    const proof = await prisma.deliveryProof.findUnique({ where: { orderId: order.id } });
    if (!proof) throw new HttpError(404, 'This order has no proof of delivery yet');
    const [packages, driver, seller] = await Promise.all([
      prisma.orderPackage.findMany({ where: { orderId: order.id, status: { not: 'CANCELLED' } }, orderBy: { sequence: 'asc' }, select: { trackingNumber: true, pickedUpAt: true } }),
      prisma.driverProfile.findUnique({ where: { userId: proof.driverId }, select: { referenceId: true, user: { select: { fullName: true } } } }),
      order.shopId
        ? prisma.shop.findUnique({ where: { id: order.shopId }, select: { shopName: true } }).then((s) => s?.shopName ?? null)
        : prisma.warehouse.findUnique({ where: { id: order.warehouseId! }, select: { name: true } }).then((w) => w?.name ?? null),
    ]);
    const named = access !== 'RESELLER';
    res.json({
      receiptNumber: proof.receiptNumber,
      orderId: order.id,
      shipmentNumber: order.shipmentNumber,
      seller,
      packageCount: proof.packageCount,
      trackingNumbers: packages.map((p) => p.trackingNumber),
      driver: { name: driver?.user.fullName ?? null, reference: driver?.referenceId ?? null },
      pickedUpAt: packages.map((p) => p.pickedUpAt).filter(Boolean).sort()[0] ?? null,
      deliveredAt: proof.signedAt,
      recipientName: named ? proof.recipientName : null,
      receivedByCustomer: proof.receivedByCustomer,
      codeVerified: proof.codeVerified,
      signatureCaptured: true,
      photoCaptured: false,
      statement: proof.statement,
      // The signature image is for the customer, the seller and admins.
      signatureAvailable: ['ADMIN', 'CUSTOMER', 'SHOP', 'WAREHOUSE'].includes(access),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/dispatch/orders/:id/proof-of-delivery/signature — the signature
// image itself, never cached, for the customer, the seller and admins.
packagesRouter.get('/dispatch/orders/:id/proof-of-delivery/signature', requireAuth, async (req, res, next) => {
  try {
    const { order, access } = await assertOrderAccess(String(req.params.id), req.user!);
    if (!['ADMIN', 'CUSTOMER', 'SHOP', 'WAREHOUSE'].includes(access)) throw new HttpError(404, 'Not found');
    const proof = await prisma.deliveryProof.findUnique({ where: { orderId: order.id }, select: { signaturePng: true } });
    if (!proof) throw new HttpError(404, 'Not found');
    // PNG from the website, SVG drawn from the app's strokes.
    const isSvg = Buffer.from(proof.signaturePng.subarray(0, 4)).toString() === '<svg';
    res.set({ 'Content-Type': isSvg ? 'image/svg+xml' : 'image/png', 'Cache-Control': 'private, no-store', 'Content-Disposition': 'inline', ...(isSvg && { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" }) });
    res.send(Buffer.from(proof.signaturePng));
  } catch (err) {
    next(err);
  }
});

// POST /api/dispatch/orders/:id/delivery-code/resend — the customer asks for
// their code again (by text when texts are set up; it's always on their
// order page). At most once a minute.
packagesRouter.post('/dispatch/orders/:id/delivery-code/resend', requireAuth, async (req, res, next) => {
  try {
    const { order, access } = await assertOrderAccess(String(req.params.id), req.user!);
    if (access !== 'CUSTOMER') throw new HttpError(404, 'Order not found');
    if (order.status !== 'PICKED_UP' || order.deliveryCodeVersion === 0) throw new HttpError(409, 'There’s no delivery code for this order right now');
    if (order.deliveryCodeLockedAt) throw new HttpError(423, 'The code is locked after too many wrong tries — the seller will send you a new one');
    if (order.deliveryCodeSentAt && Date.now() - order.deliveryCodeSentAt.getTime() < RESEND_INTERVAL_SECONDS * 1000) {
      throw new HttpError(429, 'Wait a minute before asking again');
    }
    res.json(await sendDeliveryCode(order.id));
  } catch (err) {
    next(err);
  }
});

/**
 * A new code (the old one stops working), tries back to zero, sent to the
 * customer. Nobody but the customer ever sees it — the driver asks them again.
 */
async function resetDeliveryCode(req: Parameters<typeof recordAuditEvent>[0], order: Order, by: 'VENDOR' | 'ADMIN', reason: string | null) {
  await prisma.$transaction(async (tx) => {
    await tx.order.update({
      where: { id: order.id },
      data: { deliveryCodeVersion: { increment: 1 }, deliveryCodeAttempts: 0, deliveryCodeLockedAt: null, deliveryCodeVerifiedAt: null, deliveryCodeIssuedAt: new Date() },
    });
    await recordAuditEvent(req, { action: 'delivery.code_reset', targetType: 'Order', targetId: order.id, metadata: { by, ...(reason && { reason }), previousAttempts: order.deliveryCodeAttempts, wasLocked: Boolean(order.deliveryCodeLockedAt) } }, tx);
    await logTrackingEvent(tx, order.id, 'PICKED_UP', { note: by === 'VENDOR' ? 'The seller sent the customer a new delivery code' : 'IsleVendor sent the customer a new delivery code', postedBy: req.user!.sub });
  });
  const { texted } = await sendDeliveryCode(order.id);
  emitPackages(order);
  // The driver's screen can try again straight away.
  if (order.driverId) {
    try {
      getSocketServer().to(userRoom(order.driverId)).emit('DELIVERY_CODE_RESET', { orderId: order.id });
    } catch {
      // No socket server — the driver just tries the new code.
    }
  }
  return { reset: true, texted };
}

// POST /api/dispatch/orders/:id/delivery-code/reset — the vendor that packed
// the order (shop owner, or warehouse owner/staff), after the driver called
// them about a locked code. Only once it's locked.
packagesRouter.post('/dispatch/orders/:id/delivery-code/reset', requireAuth, requireRole(...SELLER_ROLES), async (req, res, next) => {
  try {
    const { order, access } = await assertOrderAccess(String(req.params.id), req.user!);
    if (access !== 'SHOP' && access !== 'WAREHOUSE' && access !== 'ADMIN') throw new HttpError(404, 'Order not found');
    if (order.status !== 'PICKED_UP' || order.deliveryCodeVersion === 0) throw new HttpError(409, 'This order has no delivery code to reset');
    if (!order.deliveryCodeLockedAt) throw new HttpError(409, 'The code isn’t locked — the customer can find it on their order page');
    res.json(await resetDeliveryCode(req, order, access === 'ADMIN' ? 'ADMIN' : 'VENDOR', null));
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/orders/:id/delivery-code/reset — IsleVendor, any time while
// out for delivery (also a code the customer says they never got). The
// reason goes in the audit log.
packagesRouter.post('/admin/orders/:id/delivery-code/reset', requireAuth, requireRole(UserRole.ADMIN), async (req, res, next) => {
  try {
    const { reason } = adminReasonSchema.parse(req.body ?? {});
    const { order } = await assertOrderAccess(String(req.params.id), req.user!);
    if (order.status !== 'PICKED_UP' || order.deliveryCodeVersion === 0) throw new HttpError(409, 'This order has no delivery code to reset');
    res.json(await resetDeliveryCode(req, order, 'ADMIN', reason));
  } catch (err) {
    next(err);
  }
});
