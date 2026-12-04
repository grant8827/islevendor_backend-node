import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { DriverVehicleType, Prisma, PrismaClient } from '@prisma/client';
import { prisma } from './prisma.js';

// Whether a driver's vehicle can carry an order. Each vehicle type has
// default limits (the admin can change them: IsleDashVehicleLimit, else
// DEFAULT_VEHICLE_LIMITS). A driver may enter their own vehicle's real
// limits, which count only where they're smaller than the type's — a driver
// can't raise what IsleVendor has verified for that kind of vehicle. A
// driver with no vehicle on file is treated as a motorcycle.
//
// An order needs (Order, from its items at checkout):
//   weight       — deliveryWeightLb, against the vehicle's maximum weight
//   longest side — packageLongestSideIn, against the vehicle's longest
//                  cargo dimension
//   cold         — needsRefrigeration: a refrigerated vehicle, or a driver
//                  with a cold box
// Nothing recorded (older products without weights or sizes) fits any vehicle.

export const VEHICLE_TYPES = ['MOTORCYCLE', 'SEDAN', 'WAGON', 'SUV', 'CARGO_VAN', 'BOX_TRUCK', 'PICKUP_TRUCK', 'REFRIGERATED_VAN'] as const satisfies readonly DriverVehicleType[];

/** What a driver can pick when signing up or changing vehicle. The rest stay valid for drivers already on them. */
export const SIGN_UP_VEHICLE_TYPES = ['MOTORCYCLE', 'SEDAN', 'WAGON', 'SUV', 'CARGO_VAN', 'BOX_TRUCK'] as const satisfies readonly DriverVehicleType[];

export const VEHICLE_LABELS: Record<DriverVehicleType, string> = {
  MOTORCYCLE: 'Motorbike',
  SEDAN: 'Sedan',
  WAGON: 'Wagon',
  SUV: 'SUV',
  CARGO_VAN: 'Van',
  BOX_TRUCK: 'Truck',
  PICKUP_TRUCK: 'Pickup truck',
  REFRIGERATED_VAN: 'Refrigerated vehicle',
};

export interface VehicleLimits {
  maxWeightLb: Decimal;
  maxLengthIn: Decimal;
  maxWidthIn: Decimal;
  maxHeightIn: Decimal;
  refrigerated: boolean;
}

const limits = (lb: number, l: number, w: number, h: number, refrigerated = false): VehicleLimits => ({
  maxWeightLb: new Decimal(lb),
  maxLengthIn: new Decimal(l),
  maxWidthIn: new Decimal(w),
  maxHeightIn: new Decimal(h),
  refrigerated,
});

/** Conservative starting limits, before an admin sets IsleVendor's own. */
export const DEFAULT_VEHICLE_LIMITS: Record<DriverVehicleType, VehicleLimits> = {
  MOTORCYCLE: limits(40, 20, 16, 16),
  SEDAN: limits(150, 40, 30, 20),
  WAGON: limits(250, 60, 40, 28),
  SUV: limits(300, 48, 36, 30),
  CARGO_VAN: limits(1500, 96, 54, 48),
  PICKUP_TRUCK: limits(1200, 72, 60, 30),
  BOX_TRUCK: limits(5000, 168, 90, 84),
  REFRIGERATED_VAN: limits(1500, 96, 54, 48, true),
};

type Db = PrismaClient | Prisma.TransactionClient;
const dec = (v: { toString(): string }) => new Decimal(v.toString());

/** Every vehicle type's limits: the admin's where set, otherwise the defaults. */
export async function loadVehicleLimits(db: Db = prisma): Promise<Record<DriverVehicleType, VehicleLimits>> {
  const rows = await db.isleDashVehicleLimit.findMany();
  const all = { ...DEFAULT_VEHICLE_LIMITS };
  for (const r of rows) {
    all[r.vehicleType] = { maxWeightLb: dec(r.maxWeightLb), maxLengthIn: dec(r.maxLengthIn), maxWidthIn: dec(r.maxWidthIn), maxHeightIn: dec(r.maxHeightIn), refrigerated: r.refrigerated };
  }
  return all;
}

export const vehicleLimitsSchema = z
  .array(
    z.object({
      vehicleType: z.enum(VEHICLE_TYPES),
      maxWeightLb: z.number().positive().max(100_000),
      maxLengthIn: z.number().positive().max(1_000),
      maxWidthIn: z.number().positive().max(1_000),
      maxHeightIn: z.number().positive().max(1_000),
      refrigerated: z.boolean(),
    }),
  )
  .max(VEHICLE_TYPES.length)
  .refine((rows) => new Set(rows.map((r) => r.vehicleType)).size === rows.length, { message: 'Each vehicle type once' });

export async function setVehicleLimits(rows: z.infer<typeof vehicleLimitsSchema>, db: Db) {
  for (const r of rows) {
    await db.isleDashVehicleLimit.upsert({ where: { vehicleType: r.vehicleType }, create: r, update: r });
  }
}

export function vehicleLimitsToJson(all: Record<DriverVehicleType, VehicleLimits>) {
  return VEHICLE_TYPES.map((t) => ({
    vehicleType: t,
    label: VEHICLE_LABELS[t],
    signUp: (SIGN_UP_VEHICLE_TYPES as readonly string[]).includes(t),
    maxWeightLb: Number(all[t].maxWeightLb),
    maxLengthIn: Number(all[t].maxLengthIn),
    maxWidthIn: Number(all[t].maxWidthIn),
    maxHeightIn: Number(all[t].maxHeightIn),
    refrigerated: all[t].refrigerated,
  }));
}

type Num = { toString(): string } | null;

/** What a driver's profile says about their vehicle. */
export interface DriverVehicle {
  vehicleType: DriverVehicleType | null;
  hasColdBox: boolean;
  vehicleMaxWeightLb: Num;
  vehicleMaxLengthIn: Num;
  vehicleMaxWidthIn: Num;
  vehicleMaxHeightIn: Num;
}

export const DRIVER_VEHICLE_SELECT = {
  vehicleType: true,
  hasColdBox: true,
  vehicleMaxWeightLb: true,
  vehicleMaxLengthIn: true,
  vehicleMaxWidthIn: true,
  vehicleMaxHeightIn: true,
} as const;

const smaller = (own: Num, cap: Decimal) => (own === null ? cap : Decimal.min(dec(own), cap));

/** What this driver may carry: their own figures, never above their vehicle type's. */
export function effectiveLimits(v: DriverVehicle, all: Record<DriverVehicleType, VehicleLimits>): VehicleLimits {
  const type = all[v.vehicleType ?? 'MOTORCYCLE'];
  return {
    maxWeightLb: smaller(v.vehicleMaxWeightLb, type.maxWeightLb),
    maxLengthIn: smaller(v.vehicleMaxLengthIn, type.maxLengthIn),
    maxWidthIn: smaller(v.vehicleMaxWidthIn, type.maxWidthIn),
    maxHeightIn: smaller(v.vehicleMaxHeightIn, type.maxHeightIn),
    refrigerated: type.refrigerated || v.hasColdBox,
  };
}

/** What an order asks of a vehicle. */
export interface PackageNeeds {
  weightLb: Num;
  longestSideIn: Num;
  refrigerated: boolean;
}

// Packed weight (lib/packages.ts) counts once the seller has weighed the
// packages, when it's more than what was quoted.
const heavier = (a: Num | undefined, b: Num | undefined): Num => (a === null || a === undefined ? (b ?? null) : b === null || b === undefined ? a : Decimal.max(dec(a), dec(b)));

export const needsOfOrder = (o: { deliveryWeightLb: Num; packageLongestSideIn: Num; needsRefrigeration: boolean; packedWeightLb?: Num }): PackageNeeds => ({
  weightLb: heavier(o.deliveryWeightLb, o.packedWeightLb),
  longestSideIn: o.packageLongestSideIn,
  refrigerated: o.needsRefrigeration,
});

/** Why a vehicle with these limits can't take it, or null when it can. */
export function fitProblem(l: VehicleLimits, need: PackageNeeds): string | null {
  if (need.weightLb !== null && dec(need.weightLb).greaterThan(l.maxWeightLb)) {
    return `It weighs ${dec(need.weightLb).toDecimalPlaces(1).toString()} lb — your vehicle carries up to ${l.maxWeightLb.toString()} lb`;
  }
  const longest = Decimal.max(l.maxLengthIn, l.maxWidthIn, l.maxHeightIn);
  if (need.longestSideIn !== null && dec(need.longestSideIn).greaterThan(longest)) {
    return `A package is ${dec(need.longestSideIn).toString()} in long — your vehicle fits up to ${longest.toString()} in`;
  }
  if (need.refrigerated && !l.refrigerated) return 'It needs refrigeration — a refrigerated vehicle or a cold box';
  return null;
}

/** Why this driver's vehicle can't take an order with these needs, or null. A driver with no profile can't. */
export async function driverFitProblem(driverUserId: string, need: PackageNeeds, db: Db = prisma): Promise<string | null> {
  const profile = await db.driverProfile.findUnique({ where: { userId: driverUserId }, select: DRIVER_VEHICLE_SELECT });
  if (!profile) return 'No driver profile';
  return fitProblem(effectiveLimits(profile, await loadVehicleLimits(db)), need);
}

/** What a driver submits about their own vehicle. */
export const driverVehicleSchema = z.object({
  vehicleType: z.enum(VEHICLE_TYPES),
  vehicleMake: z.string().trim().max(60).nullish(),
  vehicleModel: z.string().trim().max(60).nullish(),
  vehicleYear: z.number().int().min(1950).max(2100).nullish(),
  licensePlate: z.string().trim().max(20).nullish(),
  hasColdBox: z.boolean(),
  vehicleMaxWeightLb: z.number().positive().max(100_000).nullable(),
  vehicleMaxLengthIn: z.number().positive().max(1_000).nullable(),
  vehicleMaxWidthIn: z.number().positive().max(1_000).nullable(),
  vehicleMaxHeightIn: z.number().positive().max(1_000).nullable(),
});
