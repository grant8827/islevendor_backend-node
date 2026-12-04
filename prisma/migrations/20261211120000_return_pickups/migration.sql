-- Paid IsleDash return pickups: a return-trip order for an order (modules/settlement).

-- AlterEnum
ALTER TYPE "ReturnMethod" ADD VALUE 'ISLEDASH_PICKUP';

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "return_of_order_id" UUID;

-- CreateIndex
CREATE INDEX "orders_return_of_order_id_idx" ON "orders"("return_of_order_id");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_return_of_order_id_fkey" FOREIGN KEY ("return_of_order_id") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
