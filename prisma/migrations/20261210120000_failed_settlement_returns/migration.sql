-- Failed-delivery settlement and customer returns (lib/settlement.ts).

-- CreateEnum
CREATE TYPE "FailedSettlement" AS ENUM ('PENDING_VENDOR', 'DISPUTED', 'DRIVER_PAID', 'REFUNDED_IN_FULL');

-- CreateEnum
CREATE TYPE "ReturnReason" AS ENUM ('DAMAGED', 'WRONG_ITEM', 'NOT_AS_DESCRIBED', 'CHANGED_MIND', 'OTHER');

-- CreateEnum
CREATE TYPE "ReturnMethod" AS ENUM ('DROP_OFF');

-- CreateEnum
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED', 'APPROVED', 'DECLINED', 'RECEIVED', 'CANCELLED');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "delivery_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "failed_settled_at" TIMESTAMPTZ,
ADD COLUMN     "failed_settled_by" UUID,
ADD COLUMN     "failed_settlement" "FailedSettlement",
ADD COLUMN     "failed_settlement_note" TEXT;

-- CreateTable
CREATE TABLE "return_requests" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "reason" "ReturnReason" NOT NULL,
    "note" TEXT,
    "method" "ReturnMethod" NOT NULL DEFAULT 'DROP_OFF',
    "status" "ReturnStatus" NOT NULL DEFAULT 'REQUESTED',
    "decline_reason" TEXT,
    "decided_at" TIMESTAMPTZ,
    "decided_by" UUID,
    "received_at" TIMESTAMPTZ,
    "refund_jmd" DECIMAL(12,2),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "return_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "return_requests_order_id_key" ON "return_requests"("order_id");

-- CreateIndex
CREATE INDEX "return_requests_status_idx" ON "return_requests"("status");

-- AddForeignKey
ALTER TABLE "return_requests" ADD CONSTRAINT "return_requests_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_requests" ADD CONSTRAINT "return_requests_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
