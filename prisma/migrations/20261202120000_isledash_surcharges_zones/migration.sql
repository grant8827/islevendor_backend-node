-- Slice 2 of the shipping epic: IsleDash surcharges, parish zones and
-- parish-to-parish rates, and a per-order snapshot of the IsleDash price.
-- Additive only, and every surcharge starts at 0 / off: no price changes.

ALTER TABLE "platform_settings"
  ADD COLUMN "isledash_fragile_surcharge_jmd" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "isledash_refrigeration_surcharge_jmd" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "isledash_oversized_surcharge_jmd" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "isledash_oversized_side_in" DECIMAL(7,2),
  ADD COLUMN "isledash_heavy_surcharge_jmd" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "isledash_heavy_package_lb" DECIMAL(7,2),
  ADD COLUMN "isledash_rural_surcharge_jmd" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "isledash_fuel_surcharge_percent" DECIMAL(5,2) NOT NULL DEFAULT 0;

ALTER TABLE "orders"
  ADD COLUMN "delivery_parish" TEXT,
  ADD COLUMN "isledash_quote" JSONB;

CREATE TABLE "isledash_parishes" (
  "parish" TEXT NOT NULL,
  "is_rural" BOOLEAN NOT NULL DEFAULT false,
  "isledash_available" BOOLEAN NOT NULL DEFAULT true,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "isledash_parishes_pkey" PRIMARY KEY ("parish")
);

CREATE TABLE "isledash_parish_rates" (
  "id" UUID NOT NULL,
  "parish_a" TEXT NOT NULL,
  "parish_b" TEXT NOT NULL,
  "fee_jmd" DECIMAL(12,2) NOT NULL,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "isledash_parish_rates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "isledash_parish_rates_order_check" CHECK ("parish_a" <= "parish_b"),
  CONSTRAINT "isledash_parish_rates_fee_check" CHECK ("fee_jmd" >= 0)
);

CREATE UNIQUE INDEX "isledash_parish_rates_parish_a_parish_b_key" ON "isledash_parish_rates"("parish_a", "parish_b");
