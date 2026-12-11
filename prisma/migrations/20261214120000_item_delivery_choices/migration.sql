-- Per-item delivery choices and couriers at checkout. Additive only: every
-- new column has a default (or is nullable), so existing items keep every
-- way their business offers and no courier shows to buyers until turned on.
ALTER TABLE "master_products"
  ADD COLUMN "blocked_delivery_methods" "DeliveryMethod"[] NOT NULL DEFAULT ARRAY[]::"DeliveryMethod"[],
  ADD COLUMN "blocked_courier_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "free_shipping_option" TEXT;

ALTER TABLE "shop_products"
  ADD COLUMN "blocked_delivery_methods" "DeliveryMethod"[] NOT NULL DEFAULT ARRAY[]::"DeliveryMethod"[],
  ADD COLUMN "blocked_courier_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "free_shipping_option" TEXT;

ALTER TABLE "courier_providers"
  ADD COLUMN "offered_at_checkout" BOOLEAN NOT NULL DEFAULT false;
