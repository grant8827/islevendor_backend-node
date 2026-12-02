-- Driver suspension, and events the IsleDash app syncs after being offline (modules/driverApi).

-- AlterTable
ALTER TABLE "driver_profiles" ADD COLUMN     "suspended_at" TIMESTAMPTZ,
ADD COLUMN     "suspended_by" UUID,
ADD COLUMN     "suspended_reason" TEXT;

-- CreateTable
CREATE TABLE "driver_sync_events" (
    "id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "client_event_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "order_id" UUID,
    "result" TEXT NOT NULL,
    "error" TEXT,
    "occurred_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "driver_sync_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "driver_sync_events_actor_id_client_event_id_key" ON "driver_sync_events"("actor_id", "client_event_id");

-- AddForeignKey
ALTER TABLE "driver_sync_events" ADD CONSTRAINT "driver_sync_events_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
