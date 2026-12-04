import { Prisma } from '@prisma/client';
import { prisma } from './prisma.js';
import { DRIVER_VEHICLE_SELECT, effectiveLimits, fitProblem, loadVehicleLimits, type PackageNeeds } from './vehicleCapacity.js';

// Which drivers could take an IsleDash job from a business right now: online,
// KYC-approved, accepted by that business as one of its couriers, within
// DISPATCH_RADIUS_METERS of it, and with a vehicle that can carry the job
// (lib/vehicleCapacity.ts). Nearest first. Used to offer a job when it's
// ready (dispatch.routes.ts) and to decide whether IsleDash Express can be
// offered at all (orders.routes.ts).

export const DISPATCH_RADIUS_METERS = 10_000;
// How many nearby drivers are looked at before the vehicle check.
const CANDIDATES = 100;

export type SellerRef = { shopId: string } | { warehouseId: string };

export async function driversForJob(seller: SellerRef, need: PackageNeeds, limit: number, at?: { latitude: number; longitude: number } | null): Promise<string[]> {
  // Distances from the pickup location's pin when the job has one
  // (lib/logistics.ts), otherwise from the business's own location.
  const point = (table: Prisma.Sql) => (at ? Prisma.sql`ST_SetSRID(ST_MakePoint(${at.longitude}, ${at.latitude}), 4326)` : Prisma.sql`${table}.location`);
  const nearby =
    'shopId' in seller
      ? await prisma.$queryRaw<{ user_id: string }[]>`
          SELECT dp.user_id
          FROM driver_profiles dp
          JOIN shops s ON s.id = ${seller.shopId}::uuid
          JOIN delivery_applications da
            ON da.driver_id = dp.id AND da.shop_id = s.id AND da.status = 'APPROVED'
          WHERE dp.is_online = TRUE
            AND dp.is_kyc_approved = TRUE
            AND dp.applicant_status <> 'REJECTED'
            AND dp.suspended_at IS NULL
            AND dp.current_location IS NOT NULL
            AND ST_DWithin(dp.current_location::geography, ${point(Prisma.sql`s`)}::geography, ${DISPATCH_RADIUS_METERS})
          ORDER BY dp.current_location <-> ${point(Prisma.sql`s`)}
          LIMIT ${CANDIDATES}
        `
      : await prisma.$queryRaw<{ user_id: string }[]>`
          SELECT dp.user_id
          FROM driver_profiles dp
          JOIN warehouses w ON w.id = ${seller.warehouseId}::uuid
          JOIN delivery_applications da
            ON da.driver_id = dp.id AND da.warehouse_id = w.id AND da.status = 'APPROVED'
          WHERE dp.is_online = TRUE
            AND dp.is_kyc_approved = TRUE
            AND dp.applicant_status <> 'REJECTED'
            AND dp.suspended_at IS NULL
            AND dp.current_location IS NOT NULL
            AND ST_DWithin(dp.current_location::geography, ${point(Prisma.sql`w`)}::geography, ${DISPATCH_RADIUS_METERS})
          ORDER BY dp.current_location <-> ${point(Prisma.sql`w`)}
          LIMIT ${CANDIDATES}
        `;
  if (nearby.length === 0) return [];

  const [profiles, all] = await Promise.all([
    prisma.driverProfile.findMany({ where: { userId: { in: nearby.map((d) => d.user_id) } }, select: { userId: true, ...DRIVER_VEHICLE_SELECT } }),
    loadVehicleLimits(),
  ]);
  const fits = new Set(profiles.filter((p) => fitProblem(effectiveLimits(p, all), need) === null).map((p) => p.userId));
  return nearby.map((d) => d.user_id).filter((id) => fits.has(id)).slice(0, limit);
}
