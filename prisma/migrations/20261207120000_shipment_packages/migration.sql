-- Shipments and packages: a tracking number, label and status for every
-- box, and a history of every scan (lib/packages.ts).

-- CreateEnum
CREATE TYPE "PackageStatus" AS ENUM ('PREPARING', 'LABEL_GENERATED', 'READY_FOR_PICKUP', 'PICKUP_SCAN_VERIFIED', 'PICKED_UP', 'DELIVERY_SCAN_VERIFIED', 'DELIVERED', 'DELIVERY_FAILED', 'RETURNED', 'CANCELLED', 'EXCEPTION');

-- CreateEnum
CREATE TYPE "PackageExceptionReason" AS ENUM ('MISSING', 'DAMAGED', 'WRONG_LABEL', 'REFUSED', 'WRONG_WEIGHT', 'WRONG_SIZE', 'OTHER');

-- CreateEnum
CREATE TYPE "PackageScanType" AS ENUM ('PICKUP', 'DELIVERY');

-- CreateEnum
CREATE TYPE "PackageScanResult" AS ENUM ('ACCEPTED', 'DUPLICATE', 'REJECTED');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "labels_attached_at" TIMESTAMPTZ,
ADD COLUMN     "labels_attached_by" UUID,
ADD COLUMN     "package_override_at" TIMESTAMPTZ,
ADD COLUMN     "package_override_by" UUID,
ADD COLUMN     "package_override_reason" TEXT,
ADD COLUMN     "packages_exceed_quote" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "packed_weight_lb" DECIMAL(9,2),
ADD COLUMN     "shipment_number" TEXT;

-- CreateTable
CREATE TABLE "order_packages" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "tracking_number" TEXT NOT NULL,
    "status" "PackageStatus" NOT NULL DEFAULT 'PREPARING',
    "package_type" "PackageType",
    "weight_lb" DECIMAL(9,2) NOT NULL,
    "length_in" DECIMAL(7,2),
    "width_in" DECIMAL(7,2),
    "height_in" DECIMAL(7,2),
    "is_fragile" BOOLEAN NOT NULL DEFAULT false,
    "is_perishable" BOOLEAN NOT NULL DEFAULT false,
    "needs_refrigeration" BOOLEAN NOT NULL DEFAULT false,
    "handling_note" TEXT,
    "contents" TEXT,
    "label_version" INTEGER NOT NULL DEFAULT 0,
    "label_code_hash" TEXT,
    "label_generated_at" TIMESTAMPTZ,
    "exception_reason" "PackageExceptionReason",
    "exception_note" TEXT,
    "exception_at" TIMESTAMPTZ,
    "cancelled_reason" TEXT,
    "picked_up_at" TIMESTAMPTZ,
    "delivered_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_packages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "package_scan_events" (
    "id" UUID NOT NULL,
    "package_id" UUID,
    "order_id" UUID,
    "actor_id" UUID NOT NULL,
    "scan_type" "PackageScanType",
    "result" "PackageScanResult" NOT NULL,
    "reason" TEXT,
    "client_event_id" TEXT,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "client_scanned_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "package_scan_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "order_packages_tracking_number_key" ON "order_packages"("tracking_number");

-- CreateIndex
CREATE UNIQUE INDEX "order_packages_label_code_hash_key" ON "order_packages"("label_code_hash");

-- CreateIndex
CREATE UNIQUE INDEX "order_packages_order_id_sequence_key" ON "order_packages"("order_id", "sequence");

-- CreateIndex
CREATE INDEX "package_scan_events_package_id_created_at_idx" ON "package_scan_events"("package_id", "created_at");

-- CreateIndex
CREATE INDEX "package_scan_events_order_id_created_at_idx" ON "package_scan_events"("order_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "package_scan_events_actor_id_client_event_id_key" ON "package_scan_events"("actor_id", "client_event_id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_shipment_number_key" ON "orders"("shipment_number");

-- AddForeignKey
ALTER TABLE "order_packages" ADD CONSTRAINT "order_packages_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_scan_events" ADD CONSTRAINT "package_scan_events_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "order_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_scan_events" ADD CONSTRAINT "package_scan_events_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_scan_events" ADD CONSTRAINT "package_scan_events_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Shipment numbers: ISD-00000001, ISD-00000002, ... (lib/packages.ts).
CREATE SEQUENCE "shipment_number_seq";
