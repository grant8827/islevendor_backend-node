-- Proof of delivery: the customer's delivery code and one signature per
-- delivery (lib/deliveryCode.ts).

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "delivery_code_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "delivery_code_issued_at" TIMESTAMPTZ,
ADD COLUMN     "delivery_code_locked_at" TIMESTAMPTZ,
ADD COLUMN     "delivery_code_sent_at" TIMESTAMPTZ,
ADD COLUMN     "delivery_code_verified_at" TIMESTAMPTZ,
ADD COLUMN     "delivery_code_version" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "delivery_proofs" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "receipt_number" TEXT NOT NULL,
    "driver_id" UUID NOT NULL,
    "recipient_name" TEXT NOT NULL,
    "received_by_customer" BOOLEAN NOT NULL,
    "code_verified" BOOLEAN NOT NULL,
    "package_count" INTEGER NOT NULL,
    "statement_version" TEXT NOT NULL,
    "statement" TEXT NOT NULL,
    "signature_png" BYTEA NOT NULL,
    "signature_sha256" TEXT NOT NULL,
    "signature_points" INTEGER NOT NULL,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "signed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_proofs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "delivery_proofs_order_id_key" ON "delivery_proofs"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_proofs_receipt_number_key" ON "delivery_proofs"("receipt_number");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_proofs_signature_sha256_key" ON "delivery_proofs"("signature_sha256");

-- AddForeignKey
ALTER TABLE "delivery_proofs" ADD CONSTRAINT "delivery_proofs_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_proofs" ADD CONSTRAINT "delivery_proofs_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
