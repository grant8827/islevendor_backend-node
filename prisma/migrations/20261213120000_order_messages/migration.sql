-- Private two-person chats about an order (customer, driver, seller,
-- reseller). Adds one table; nothing existing changes.

-- CreateEnum
CREATE TYPE "OrderChatSide" AS ENUM ('CUSTOMER', 'DRIVER', 'SELLER', 'RESELLER');

-- CreateTable
CREATE TABLE "order_messages" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "from_side" "OrderChatSide" NOT NULL,
    "to_side" "OrderChatSide" NOT NULL,
    "pair_key" TEXT NOT NULL,
    "driver_user_id" UUID,
    "sender_user_id" UUID,
    "body" TEXT NOT NULL,
    "read_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "order_messages_order_id_pair_key_created_at_idx" ON "order_messages"("order_id", "pair_key", "created_at");

-- CreateIndex
CREATE INDEX "order_messages_driver_user_id_created_at_idx" ON "order_messages"("driver_user_id", "created_at");

-- AddForeignKey
ALTER TABLE "order_messages" ADD CONSTRAINT "order_messages_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_messages" ADD CONSTRAINT "order_messages_sender_user_id_fkey" FOREIGN KEY ("sender_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_messages" ADD CONSTRAINT "order_messages_driver_user_id_fkey" FOREIGN KEY ("driver_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
