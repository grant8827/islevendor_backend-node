-- Shipping slice 5: what a business paid an outside courier for its own delivery,
-- for its shipping report. Optional; existing orders have none.
ALTER TABLE "orders" ADD COLUMN "courier_cost_jmd" DECIMAL(12,2);
