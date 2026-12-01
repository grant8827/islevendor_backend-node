-- Slice 1 of the shipping epic: product package details, km pricing,
-- volumetric weight and the IsleDash driver/platform split.
-- Additive only: a backend from before this migration keeps working.

CREATE TYPE "PackageType" AS ENUM ('ENVELOPE', 'PADDED_ENVELOPE', 'SMALL_BOX', 'MEDIUM_BOX', 'LARGE_BOX', 'EXTRA_LARGE_BOX', 'SHIPPING_BAG', 'CRATE', 'PALLET', 'CUSTOM');

ALTER TABLE "master_products"
  ADD COLUMN "packaging_weight_lb" DECIMAL(7,2),
  ADD COLUMN "package_length_in" DECIMAL(7,2),
  ADD COLUMN "package_width_in" DECIMAL(7,2),
  ADD COLUMN "package_height_in" DECIMAL(7,2),
  ADD COLUMN "package_type" "PackageType",
  ADD COLUMN "is_fragile" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "is_perishable" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "needs_refrigeration" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "shop_products"
  ADD COLUMN "packaging_weight_lb" DECIMAL(7,2),
  ADD COLUMN "package_length_in" DECIMAL(7,2),
  ADD COLUMN "package_width_in" DECIMAL(7,2),
  ADD COLUMN "package_height_in" DECIMAL(7,2),
  ADD COLUMN "package_type" "PackageType",
  ADD COLUMN "is_fragile" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "is_perishable" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "needs_refrigeration" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "orders"
  ADD COLUMN "delivery_distance_km" DECIMAL(7,2),
  ADD COLUMN "isledash_commission_jmd" DECIMAL(12,2) NOT NULL DEFAULT 0;

UPDATE "orders" SET "delivery_distance_km" = ROUND("delivery_distance_miles" * 1.609344, 2)
WHERE "delivery_distance_miles" IS NOT NULL;

ALTER TABLE "platform_settings"
  ADD COLUMN "isledash_included_km" DECIMAL(6,2) NOT NULL DEFAULT 0,
  ADD COLUMN "isledash_per_km_jmd" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "isledash_max_km" DECIMAL(6,2),
  ADD COLUMN "isledash_volumetric_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "isledash_volumetric_divisor" DECIMAL(7,2) NOT NULL DEFAULT 139,
  ADD COLUMN "isledash_driver_share_percent" INTEGER NOT NULL DEFAULT 100,
  ADD CONSTRAINT "platform_settings_driver_share_check" CHECK ("isledash_driver_share_percent" BETWEEN 0 AND 100),
  ADD CONSTRAINT "platform_settings_volumetric_divisor_check" CHECK ("isledash_volumetric_divisor" > 0);

-- Carry the current mile pricing over as the same prices in km. The driver
-- keeps 100% until an admin changes it.
UPDATE "platform_settings" SET
  "isledash_included_km" = ROUND("isledash_included_miles" * 1.609344, 2),
  "isledash_per_km_jmd" = ROUND("isledash_per_mile_jmd" / 1.609344, 2),
  "isledash_max_km" = ROUND("isledash_max_miles" * 1.609344, 2);
