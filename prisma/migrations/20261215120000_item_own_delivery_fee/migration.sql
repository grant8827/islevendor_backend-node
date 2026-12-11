-- An item's own-delivery fee. Additive only: null means the business's fee
-- from its Shipping tab, so existing items are priced as before.
ALTER TABLE "master_products" ADD COLUMN "own_delivery_fee_jmd" DECIMAL(12,2);
ALTER TABLE "shop_products" ADD COLUMN "own_delivery_fee_jmd" DECIMAL(12,2);
