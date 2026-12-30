import { Router } from 'express';
import { UserRole } from '@prisma/client';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { prisma } from '../../lib/prisma.js';
import { pinOf } from '../../lib/orderAccess.js';
import { ITEMS_IN_ORDER, summarizeItems, toItemView } from '../../lib/orderItems.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { DRIVER_VEHICLE_SELECT, driverVehicleSchema, effectiveLimits, loadVehicleLimits, vehicleLimitsToJson } from '../../lib/vehicleCapacity.js';

export const driversRouter = Router();

// How many days out an expiring document starts showing in the driver's
// login alert popup — see frontend DriverDashboard.jsx.
const EXPIRY_ALERT_WINDOW_DAYS = 7;

type DriverDocumentType = 'license' | 'insurance' | 'registration';

interface DocumentAlert {
  documentType: DriverDocumentType;
  label: string;
  expiryDate: string; // ISO date
  daysUntilExpiry: number; // negative once the document has expired
  isExpired: boolean;
  renewalPending: boolean; // a new copy is waiting for an admin
}

const DOCUMENTS: { type: DriverDocumentType; label: string; expiryField: 'licenseExpiry' | 'insuranceCertExpiry' | 'registrationCertExpiry' }[] = [
  { type: 'license', label: "Driver's license", expiryField: 'licenseExpiry' },
  { type: 'insurance', label: 'Certificate of insurance', expiryField: 'insuranceCertExpiry' },
  { type: 'registration', label: 'Certificate of registration', expiryField: 'registrationCertExpiry' },
];

// Whole-day difference, ignoring time-of-day, so "expires today" reads as 0
// regardless of what time the driver happens to log in.
function daysBetween(from: Date, to: Date): number {
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
  const b = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
  return Math.round((b - a) / MS_PER_DAY);
}

// A driver's own KYC documents that are expired or expiring within
// EXPIRY_ALERT_WINDOW_DAYS days — the frontend shows these as a popup right
// after login. Deliberately forward-looking only: a document that was
// already expired, or whose name didn't match the applicant, is rejected
// during onboarding (see onboarding.routes.ts's verifyRequiredDocument) and
// never reaches storage, so anything surfaced here became a problem
// *after* it was accepted, purely from the passage of time.
driversRouter.get('/me/document-alerts', requireAuth, requireRole(UserRole.DRIVER, UserRole.ADMIN), async (req, res, next) => {
  try {
    const driver = await prisma.driverProfile.findUnique({
      where: { userId: req.user!.sub },
      select: { id: true, licenseExpiry: true, insuranceCertExpiry: true, registrationCertExpiry: true },
    });
    if (!driver) return res.json({ alerts: [] });

    const waiting = await prisma.documentRenewal.findMany({
      where: { applicantType: 'driver', applicantId: driver.id, status: 'PENDING' },
      select: { kind: true },
    });
    const today = new Date();
    const alerts: DocumentAlert[] = [];

    for (const doc of DOCUMENTS) {
      const expiry = driver[doc.expiryField];
      if (!expiry) continue;

      const daysUntilExpiry = daysBetween(today, expiry);
      if (daysUntilExpiry <= EXPIRY_ALERT_WINDOW_DAYS) {
        alerts.push({
          documentType: doc.type,
          label: doc.label,
          expiryDate: expiry.toISOString().slice(0, 10),
          daysUntilExpiry,
          isExpired: daysUntilExpiry < 0,
          renewalPending: waiting.some((w) => w.kind === doc.type),
        });
      }
    }

    alerts.sort((a, b) => a.daysUntilExpiry - b.daysUntilExpiry);
    res.json({ alerts });
  } catch (err) {
    next(err);
  }
});

// The driver's own Delivery/Delivered tabs (DeliveryPanel.jsx): orders
// assigned to them (Order.driverId — set by dispatch.gateway.ts's
// driver:acceptJob or a label scan), split by status. `inProgress` is
// everything not yet handed over: accepted but still at the seller
// (READY_FOR_PICKUP — scan the label to pick it up) and on the way
// (PICKED_UP — mark it delivered); `delivered` is DELIVERED, most recent first,
// capped since a long-tenured driver's full history isn't what this tab is
// for (that's a future "delivery history" concern, not asked for here).
const DELIVERED_HISTORY_LIMIT = 50;

driversRouter.get('/me/deliveries', requireAuth, requireRole(UserRole.DRIVER, UserRole.ADMIN), async (req, res, next) => {
  try {
    const include = {
      customer: { select: { fullName: true, phoneNumber: true } },
      items: ITEMS_IN_ORDER,
      resellerStore: { select: { storeName: true } },
      shop: { select: { shopName: true, addressLine: true, pickupAddress: true, parish: true } },
      warehouse: { select: { name: true, addressLine: true, parish: true } },
      pickupLocation: true,
      returnOf: { select: { deliveryAddress: true, deliveryParish: true, items: { select: { title: true } } } },
      // Each box to scan at pickup and at the door (lib/packages.ts).
      packages: {
        where: { status: { not: 'CANCELLED' } },
        orderBy: { sequence: 'asc' },
        select: { id: true, sequence: true, trackingNumber: true, status: true, weightLb: true, isFragile: true, isPerishable: true, needsRefrigeration: true, handlingNote: true, exceptionReason: true },
      },
    } as const;

    const [inProgress, delivered] = await Promise.all([
      prisma.order.findMany({
        // DELIVERY_FAILED: the package still has to go back to the seller.
        where: { driverId: req.user!.sub, status: { in: ['READY_FOR_PICKUP', 'PICKED_UP', 'DELIVERY_FAILED'] } },
        include,
        orderBy: { createdAt: 'asc' }, // oldest-accepted first — first in line to deliver
      }),
      prisma.order.findMany({
        where: { driverId: req.user!.sub, status: 'DELIVERED' },
        include,
        orderBy: { deliveredAt: 'desc' },
        take: DELIVERED_HISTORY_LIMIT,
      }),
    ]);

    const normalize = (o: (typeof inProgress)[number]) => ({
      id: o.id,
      // READY_FOR_PICKUP: go to the seller and scan the label; PICKED_UP: on the way.
      status: o.status,
      itemTitle: o.returnOf ? `Return: ${summarizeItems(o.returnOf.items)}` : summarizeItems(o.items),
      itemImageUrl: o.items[0]?.imageUrl ?? null,
      items: o.items.map(toItemView),
      sellerName: o.resellerStore?.storeName ?? o.shop?.shopName ?? null,
      deliveryAddress: o.deliveryAddress,
      deliveryLocation: pinOf(o),
      buyerName: o.customer.fullName,
      buyerPhone: o.customer.phoneNumber,
      driverFeeJmd: o.driverFeeJmd,
      isExpress: o.isExpress,
      deliveryParish: o.deliveryParish,
      weightLb: o.deliveryWeightLb,
      longestSideIn: o.packageLongestSideIn,
      needsRefrigeration: o.needsRefrigeration,
      deliveryFailureReason: o.deliveryFailureReason,
      deliveryFailureNote: o.deliveryFailureNote,
      shipmentNumber: o.shipmentNumber,
      packages: o.packages.map((p) => ({ ...p, weightLb: Number(p.weightLb) })),
      createdAt: o.createdAt,
      deliveredAt: o.deliveredAt,
      proofOfDeliveryImageUrl: o.proofOfDeliveryImageUrl,
      proofOfDeliveryType: o.proofOfDeliveryType,
      proofOfDeliveryCheck: o.proofOfDeliveryCheck,
      // Where to collect it.
      // A return pickup (lib/returnTrips.ts): collected from the customer,
      // taken to the business.
      isReturnTrip: Boolean(o.returnOfOrderId),
      pickupFrom: o.returnOfOrderId ? `${o.customer.fullName} (return)` : o.shop ? o.shop.shopName : (o.warehouse?.name ?? null),
      // The pickup location the seller chose (lib/logistics.ts), else its own address.
      pickupAddress: o.returnOf
        ? `${o.returnOf.deliveryAddress}${o.returnOf.deliveryParish ? `, ${o.returnOf.deliveryParish}` : ''}`
        : o.pickupLocation
        ? `${o.pickupLocation.name} — ${[o.pickupLocation.addressLine, o.pickupLocation.community, o.pickupLocation.town].filter(Boolean).join(', ')}, ${o.pickupLocation.parish}`
        : o.shop
          ? `${o.shop.pickupAddress || o.shop.addressLine}, ${o.shop.parish}`
          : o.warehouse
            ? `${o.warehouse.addressLine}, ${o.warehouse.parish}`
            : null,
      pickupLocation: o.pickupLocation && {
        latitude: o.pickupLocation.latitude === null ? null : Number(o.pickupLocation.latitude),
        longitude: o.pickupLocation.longitude === null ? null : Number(o.pickupLocation.longitude),
        landmark: o.pickupLocation.landmark,
        openingHours: o.pickupLocation.openingHours,
        instructions: o.pickupLocation.instructions,
      },
      pickupWindowStart: o.pickupWindowStart,
      pickupWindowEnd: o.pickupWindowEnd,
      pickupContact: o.pickupContactName || o.pickupContactPhone || o.pickupLocation?.contactName || o.pickupLocation?.phoneNumber
        ? { name: o.pickupContactName ?? o.pickupLocation?.contactName ?? null, phone: o.pickupContactPhone ?? o.pickupLocation?.phoneNumber ?? null }
        : null,
      pickupNotes: o.pickupNotes,
    });

    res.json({ inProgress: inProgress.map(normalize), delivered: delivered.map(normalize) });
  } catch (err) {
    next(err);
  }
});

// The driver's vehicle and what it may carry (lib/vehicleCapacity.ts): what
// they've said about it, their vehicle type's limits, and the limits that
// apply — the smaller of the two.
async function vehicleView(userId: string) {
  const [profile, all] = await Promise.all([
    prisma.driverProfile.findUnique({
      where: { userId },
      select: { ...DRIVER_VEHICLE_SELECT, vehicleMake: true, vehicleModel: true, vehicleYear: true, licensePlate: true },
    }),
    loadVehicleLimits(),
  ]);
  if (!profile) throw new HttpError(404, 'No driver profile');
  const limits = effectiveLimits(profile, all);
  const num = (v: { toString(): string } | null) => (v === null ? null : Number(v.toString()));
  return {
    vehicleType: profile.vehicleType,
    vehicleMake: profile.vehicleMake,
    vehicleModel: profile.vehicleModel,
    vehicleYear: profile.vehicleYear,
    licensePlate: profile.licensePlate,
    hasColdBox: profile.hasColdBox,
    vehicleMaxWeightLb: num(profile.vehicleMaxWeightLb),
    vehicleMaxLengthIn: num(profile.vehicleMaxLengthIn),
    vehicleMaxWidthIn: num(profile.vehicleMaxWidthIn),
    vehicleMaxHeightIn: num(profile.vehicleMaxHeightIn),
    limits: { maxWeightLb: num(limits.maxWeightLb), maxLengthIn: num(limits.maxLengthIn), maxWidthIn: num(limits.maxWidthIn), maxHeightIn: num(limits.maxHeightIn), refrigerated: limits.refrigerated },
    vehicleTypes: vehicleLimitsToJson(all),
  };
}

driversRouter.get('/me/vehicle', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    res.json(await vehicleView(req.user!.sub));
  } catch (err) {
    next(err);
  }
});

driversRouter.put('/me/vehicle', requireAuth, requireRole(UserRole.DRIVER), async (req, res, next) => {
  try {
    const input = driverVehicleSchema.parse(req.body);
    const updated = await prisma.driverProfile.updateMany({ where: { userId: req.user!.sub }, data: input });
    if (updated.count === 0) throw new HttpError(404, 'No driver profile');
    res.json(await vehicleView(req.user!.sub));
  } catch (err) {
    next(err);
  }
});
