-- Seller logistics: pickup locations, packaging templates, a business's own
-- couriers, and pickup scheduling on orders (modules/logistics).

-- CreateEnum
CREATE TYPE "CourierRateMethod" AS ENUM ('FIXED', 'WEIGHT', 'DISTANCE', 'PARISH', 'CUSTOM');

-- AlterTable
ALTER TABLE "master_products" ADD COLUMN     "pickup_location_id" UUID;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "courier_provider_id" UUID,
ADD COLUMN     "pickup_contact_name" TEXT,
ADD COLUMN     "pickup_contact_phone" TEXT,
ADD COLUMN     "pickup_location_id" UUID,
ADD COLUMN     "pickup_notes" TEXT,
ADD COLUMN     "pickup_offered_at" TIMESTAMPTZ,
ADD COLUMN     "pickup_window_end" TIMESTAMPTZ,
ADD COLUMN     "pickup_window_start" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "shop_products" ADD COLUMN     "pickup_location_id" UUID;

-- CreateTable
CREATE TABLE "pickup_locations" (
    "id" UUID NOT NULL,
    "shop_id" UUID,
    "warehouse_id" UUID,
    "name" TEXT NOT NULL,
    "contact_name" TEXT,
    "phone_number" TEXT,
    "address_line" TEXT NOT NULL,
    "community" TEXT,
    "town" TEXT,
    "parish" TEXT NOT NULL,
    "landmark" TEXT,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "opening_hours" TEXT,
    "instructions" TEXT,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pickup_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "packaging_templates" (
    "id" UUID NOT NULL,
    "shop_id" UUID,
    "warehouse_id" UUID,
    "name" TEXT NOT NULL,
    "package_type" "PackageType" NOT NULL,
    "empty_weight_lb" DECIMAL(7,2) NOT NULL,
    "length_in" DECIMAL(7,2) NOT NULL,
    "width_in" DECIMAL(7,2) NOT NULL,
    "height_in" DECIMAL(7,2) NOT NULL,
    "inner_length_in" DECIMAL(7,2),
    "inner_width_in" DECIMAL(7,2),
    "inner_height_in" DECIMAL(7,2),
    "max_weight_lb" DECIMAL(9,2),
    "max_items" INTEGER,
    "categories" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "handling_note" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "packaging_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "courier_providers" (
    "id" UUID NOT NULL,
    "shop_id" UUID,
    "warehouse_id" UUID,
    "company_name" TEXT NOT NULL,
    "contact_name" TEXT,
    "phone_number" TEXT,
    "email" TEXT,
    "website" TEXT,
    "tracking_url_template" TEXT,
    "rate_method" "CourierRateMethod" NOT NULL DEFAULT 'FIXED',
    "fixed_fee_jmd" DECIMAL(12,2),
    "included_weight_lb" DECIMAL(9,2),
    "per_lb_jmd" DECIMAL(12,2),
    "per_km_jmd" DECIMAL(12,2),
    "parish_fees" JSONB,
    "parishes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "max_weight_lb" DECIMAL(9,2),
    "max_length_in" DECIMAL(7,2),
    "delivery_time" TEXT,
    "instructions" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "courier_providers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "pickup_locations_shop_id_idx" ON "pickup_locations"("shop_id");

-- CreateIndex
CREATE INDEX "pickup_locations_warehouse_id_idx" ON "pickup_locations"("warehouse_id");

-- CreateIndex
CREATE INDEX "packaging_templates_shop_id_idx" ON "packaging_templates"("shop_id");

-- CreateIndex
CREATE INDEX "packaging_templates_warehouse_id_idx" ON "packaging_templates"("warehouse_id");

-- CreateIndex
CREATE INDEX "courier_providers_shop_id_idx" ON "courier_providers"("shop_id");

-- CreateIndex
CREATE INDEX "courier_providers_warehouse_id_idx" ON "courier_providers"("warehouse_id");

-- AddForeignKey
ALTER TABLE "master_products" ADD CONSTRAINT "master_products_pickup_location_id_fkey" FOREIGN KEY ("pickup_location_id") REFERENCES "pickup_locations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shop_products" ADD CONSTRAINT "shop_products_pickup_location_id_fkey" FOREIGN KEY ("pickup_location_id") REFERENCES "pickup_locations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pickup_locations" ADD CONSTRAINT "pickup_locations_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pickup_locations" ADD CONSTRAINT "pickup_locations_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packaging_templates" ADD CONSTRAINT "packaging_templates_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packaging_templates" ADD CONSTRAINT "packaging_templates_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "courier_providers" ADD CONSTRAINT "courier_providers_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "courier_providers" ADD CONSTRAINT "courier_providers_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_pickup_location_id_fkey" FOREIGN KEY ("pickup_location_id") REFERENCES "pickup_locations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_courier_provider_id_fkey" FOREIGN KEY ("courier_provider_id") REFERENCES "courier_providers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
