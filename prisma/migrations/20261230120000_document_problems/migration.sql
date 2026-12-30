-- Why a driver's, reseller's or small vendor's document didn't check out, in
-- plain words, as warehouses already have.
ALTER TABLE "driver_profiles" ADD COLUMN "document_problems" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "reseller_stores" ADD COLUMN "document_problems" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "shops" ADD COLUMN "document_problems" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Until now a document nobody could check looked the same as one that was
-- checked and couldn't be read. Mark the ones still awaiting a decision so
-- they're checked again (src/lib/documentRecheck.ts); the wording has to
-- match problemsFor() there.
UPDATE "driver_profiles" SET "document_problems" = array_remove(ARRAY[
    CASE WHEN "license_verification_status" = 'NEEDS_REVIEW' THEN 'Driver''s licence: The document check service was unavailable' END,
    CASE WHEN "insurance_verification_status" = 'NEEDS_REVIEW' THEN 'Insurance: The document check service was unavailable' END,
    CASE WHEN "registration_verification_status" = 'NEEDS_REVIEW' THEN 'Registration: The document check service was unavailable' END
  ], NULL)
  WHERE "applicant_status" = 'PENDING_REVIEW';
UPDATE "reseller_stores" SET "document_problems" = ARRAY['Photo ID: The document check service was unavailable']
  WHERE "applicant_status" = 'PENDING_REVIEW' AND "id_doc_verification_status" = 'NEEDS_REVIEW';
UPDATE "shops" SET "document_problems" = ARRAY['Photo ID: The document check service was unavailable']
  WHERE "applicant_status" = 'PENDING_REVIEW' AND "gov_id_verification_status" = 'NEEDS_REVIEW';
