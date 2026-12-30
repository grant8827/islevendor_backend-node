-- A new copy of a sign-up document (renewed, or asked for again), kept
-- alongside the one on file until an admin approves it.
CREATE TYPE "DocumentRenewalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'REPLACED');

CREATE TABLE "document_renewals" (
  "id" UUID NOT NULL,
  "applicant_type" TEXT NOT NULL,
  "applicant_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "reference" TEXT,
  "status" "DocumentRenewalStatus" NOT NULL DEFAULT 'PENDING',
  "verification_status" "DocumentVerificationStatus" NOT NULL,
  "holder_name" TEXT,
  "expiry" DATE,
  "issued_on" DATE,
  "problems" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "uploaded_by" UUID,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decided_at" TIMESTAMPTZ,
  "decided_by" UUID,
  "reason" TEXT,
  CONSTRAINT "document_renewals_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "document_renewals_status_created_at_idx" ON "document_renewals"("status", "created_at");
CREATE INDEX "document_renewals_applicant_type_applicant_id_kind_idx" ON "document_renewals"("applicant_type", "applicant_id", "kind");
-- One waiting copy per document (Prisma can't express a partial index).
CREATE UNIQUE INDEX "document_renewals_one_pending" ON "document_renewals"("applicant_type", "applicant_id", "kind") WHERE "status" = 'PENDING';
