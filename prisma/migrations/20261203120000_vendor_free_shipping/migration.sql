-- Shipping slice 3: vendor-funded free shipping. Everything starts off: no
-- product offers free shipping until its business turns it on and agrees to
-- the policy, so existing orders and prices are unchanged.

-- Which deliveries qualify, per business (lib/freeShipping.ts).
ALTER TABLE "warehouses"
  ADD COLUMN "free_shipping_methods" "DeliveryMethod"[] NOT NULL DEFAULT ARRAY['ISLEDASH']::"DeliveryMethod"[],
  ADD COLUMN "free_shipping_parishes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "free_shipping_max_km" DECIMAL(7,2),
  ADD COLUMN "free_shipping_min_order_jmd" DECIMAL(12,2),
  ADD COLUMN "free_shipping_max_weight_lb" DECIMAL(9,2),
  ADD COLUMN "free_shipping_starts_at" TIMESTAMPTZ,
  ADD COLUMN "free_shipping_ends_at" TIMESTAMPTZ,
  ADD COLUMN "free_shipping_max_funded_jmd" DECIMAL(12,2);

ALTER TABLE "shops"
  ADD COLUMN "free_shipping_methods" "DeliveryMethod"[] NOT NULL DEFAULT ARRAY['ISLEDASH']::"DeliveryMethod"[],
  ADD COLUMN "free_shipping_parishes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "free_shipping_max_km" DECIMAL(7,2),
  ADD COLUMN "free_shipping_min_order_jmd" DECIMAL(12,2),
  ADD COLUMN "free_shipping_max_weight_lb" DECIMAL(9,2),
  ADD COLUMN "free_shipping_starts_at" TIMESTAMPTZ,
  ADD COLUMN "free_shipping_ends_at" TIMESTAMPTZ,
  ADD COLUMN "free_shipping_max_funded_jmd" DECIMAL(12,2);

-- The product flag and the business's acknowledgment of the policy.
ALTER TABLE "master_products"
  ADD COLUMN "offers_free_shipping" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "free_shipping_acknowledged_at" TIMESTAMPTZ,
  ADD COLUMN "free_shipping_acknowledged_by" UUID,
  ADD COLUMN "free_shipping_policy_version" TEXT;

ALTER TABLE "shop_products"
  ADD COLUMN "offers_free_shipping" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "free_shipping_acknowledged_at" TIMESTAMPTZ,
  ADD COLUMN "free_shipping_acknowledged_by" UUID,
  ADD COLUMN "free_shipping_policy_version" TEXT;

-- What the business paid towards an order's delivery, and how it was worked out.
ALTER TABLE "orders"
  ADD COLUMN "vendor_shipping_jmd" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "shipping_funding" JSONB;

ALTER TABLE "order_items" ADD COLUMN "free_shipping" BOOLEAN NOT NULL DEFAULT false;
