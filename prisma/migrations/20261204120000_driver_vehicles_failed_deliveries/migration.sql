-- Shipping slice 4: vehicle capacity, failed deliveries and returns, outside
-- courier tracking, IsleDash Express. Express starts switched off; vehicle
-- limits start at the defaults below, which an admin can change.

ALTER TYPE "DriverVehicleType" ADD VALUE IF NOT EXISTS 'SUV';
ALTER TYPE "DriverVehicleType" ADD VALUE IF NOT EXISTS 'PICKUP_TRUCK';
ALTER TYPE "DriverVehicleType" ADD VALUE IF NOT EXISTS 'REFRIGERATED_VAN';

ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'DELIVERY_FAILED' AFTER 'DELIVERED';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'RETURNED' AFTER 'DELIVERY_FAILED';

CREATE TYPE "DeliveryFailureReason" AS ENUM ('CUSTOMER_UNAVAILABLE', 'WRONG_ADDRESS', 'REFUSED', 'UNSAFE_LOCATION', 'DAMAGED', 'OTHER');

ALTER TABLE "driver_profiles"
  ADD COLUMN "vehicle_max_weight_lb" DECIMAL(9,2),
  ADD COLUMN "vehicle_max_length_in" DECIMAL(7,2),
  ADD COLUMN "vehicle_max_width_in" DECIMAL(7,2),
  ADD COLUMN "vehicle_max_height_in" DECIMAL(7,2);

ALTER TABLE "orders"
  ADD COLUMN "package_longest_side_in" DECIMAL(7,2),
  ADD COLUMN "needs_refrigeration" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "is_express" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "delivery_failure_reason" "DeliveryFailureReason",
  ADD COLUMN "delivery_failure_note" TEXT,
  ADD COLUMN "delivery_failed_at" TIMESTAMPTZ,
  ADD COLUMN "returned_at" TIMESTAMPTZ,
  ADD COLUMN "courier_name" TEXT,
  ADD COLUMN "tracking_number" TEXT,
  ADD COLUMN "tracking_url" TEXT;

ALTER TABLE "platform_settings"
  ADD COLUMN "isledash_express_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "isledash_express_surcharge_jmd" DECIMAL(12,2) NOT NULL DEFAULT 0;

CREATE TABLE "isledash_vehicle_limits" (
  "vehicle_type" "DriverVehicleType" NOT NULL,
  "max_weight_lb" DECIMAL(9,2) NOT NULL,
  "max_length_in" DECIMAL(7,2) NOT NULL,
  "max_width_in" DECIMAL(7,2) NOT NULL,
  "max_height_in" DECIMAL(7,2) NOT NULL,
  "refrigerated" BOOLEAN NOT NULL DEFAULT false,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "isledash_vehicle_limits_pkey" PRIMARY KEY ("vehicle_type")
);
