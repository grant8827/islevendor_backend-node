import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireCurrentAdmin } from '../../middleware/requireAdmin.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { kycUpload } from '../uploads/uploads.routes.js';
import { trnSchema } from '../../lib/trn.js';
import { PARISHES, type Parish } from '../../lib/parishes.js';
import { verifyKycDocument, type DocumentExpectations, type KycDocumentType, type DocumentCheckResult } from '../../lib/ocrClient.js';
import { DOCUMENT_LABELS, problemsFor } from '../../lib/applicantDocuments.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { SIGN_UP_VEHICLE_TYPES } from '../../lib/vehicleCapacity.js';
import {
  deleteDocument,
  documentKindsFor,
  issueDocumentLink,
  loadDocumentReferences,
  resolveStoredDocument,
  verifyDocumentLink,
  type ApplicantType,
} from '../../lib/kycDocuments.js';
import {
  registerWarehouseApplicant,
  registerResellerApplicant,
  registerVendorApplicant,
  registerDriverApplicant,
} from './onboarding.service.js';

export const onboardingRouter = Router();

// ─────────────────────────────────────────────────────────────────────────
// Shared multipart/zod plumbing
// ─────────────────────────────────────────────────────────────────────────

// Every onboarding form is submitted as multipart/form-data (text fields +
// KYC document files) in one request — see ISLE-105. Multer/busboy gives
// repeated-name fields (e.g. coverageParishes appended more than once) back
// as an array, and a single occurrence back as a bare string; this
// normalizes either shape to string[] for zod.
function toArray(value: unknown): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

// multer's fileFilter check happens per-file — HttpError thrown from a
// fileFilter propagates through Express's error-handling middleware chain,
// so no extra try/catch is needed around kycUpload.fields(...) itself.
type UploadedFiles = Record<string, Express.Multer.File[] | undefined>;

function fileUrl(files: UploadedFiles, field: string): string | undefined {
  const file = files[field]?.[0];
  // Opaque reference to a private object. It is deliberately not an HTTP URL.
  return file ? `private-kyc://${file.filename}` : undefined;
}

function requireFileUrl(files: UploadedFiles, field: string, label: string): string {
  const url = fileUrl(files, field);
  if (!url) throw new HttpError(400, `${label} is required`);
  return url;
}

// Runs the FastAPI OCR check (src/lib/ocrClient.ts) on one required
// onboarding document — a driver's license/insurance/registration, a
// reseller/small-vendor's own photo ID, or a warehouse's TRN card, COCJ
// business registration and proof of address. Only objective date failures
// are rejected outright, before any account/profile is created: an
// *expired* document, or a proof of address issued more than 90 days ago.
// A name or details mismatch (TRN, licence plate, address) is NOT rejected:
// OCR on phone photos misreads fonts, middle names, maiden names, business-
// owned vehicles and digits, so a false mismatch would wrongly lock out a
// legitimate applicant with no recourse. Instead it's stored as a flag (see
// toDocumentVerificationStatus) for the admin reviewing the application in
// the /pending queue to check against the actual document. A document the
// OCR service couldn't confidently read at all (`needs_review`) is likewise
// not rejected — see ocrClient.ts's uncheckedResult doc comment.
async function verifyRequiredDocument(
  files: UploadedFiles,
  field: string,
  documentType: KycDocumentType,
  label: string,
  expectedName: string,
  expect: DocumentExpectations = {},
): Promise<DocumentCheckResult> {
  const file = files[field]?.[0];
  if (!file) throw new HttpError(400, `${label} is required`);

  const result = await verifyKycDocument(file.path, file.mimetype, documentType, expectedName, expect);

  if (result.status === 'expired') {
    throw new HttpError(400, `${label} has expired — upload a current one.`);
  }
  if (result.status === 'stale') {
    throw new HttpError(400, `${label} is more than 3 months old — upload one issued in the last 3 months.`);
  }
  return result;
}

function toDocumentVerificationStatus(
  status: DocumentCheckResult['status'],
): 'VERIFIED' | 'NAME_MISMATCH' | 'DETAILS_MISMATCH' | 'NEEDS_REVIEW' {
  // 'expired' and 'stale' never get here — verifyRequiredDocument above
  // throws on them.
  if (status === 'verified') return 'VERIFIED';
  if (status === 'name_mismatch') return 'NAME_MISMATCH';
  if (status === 'details_mismatch') return 'DETAILS_MISMATCH';
  return 'NEEDS_REVIEW';
}

const accountSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  fullName: z.string().min(1),
  phoneNumber: z.string().min(7),
});

const parishSchema = z.enum(PARISHES as unknown as [Parish, ...Parish[]]);

// z.coerce.boolean() treats the string "false" as truthy (Boolean("false")
// is true) — multipart fields are always strings, so checkboxes need this
// instead.
const boolFromFormField = z.preprocess((v) => v === 'true' || v === true, z.boolean());

const slaAcceptedSchema = z.preprocess(
  (v) => v === 'true' || v === true,
  z.boolean().refine((v) => v === true, { message: 'You must accept the SLA/terms to continue' }),
);

const markupSchema = z.coerce.number().min(1, 'Markup must be at least 1%').max(100, 'Markup cannot exceed 100%');

const payoutSchema = z
  .object({
    payoutMethod: z.enum(['BANK', 'LYNK_WALLET']),
    bankName: z.string().optional(),
    accountHolderName: z.string().optional(),
    accountNumber: z.string().optional(),
    branchCode: z.string().optional(),
    lynkWalletId: z.string().optional(),
  })
  .refine(
    (v) => (v.payoutMethod === 'BANK' ? Boolean(v.bankName && v.accountHolderName && v.accountNumber && v.branchCode) : true),
    { message: 'Bank name, account holder name, account number, and branch code are all required for bank payout' },
  )
  .refine((v) => (v.payoutMethod === 'LYNK_WALLET' ? Boolean(v.lynkWalletId) : true), {
    message: 'Lynk wallet ID is required for Lynk payout',
  });

// ─────────────────────────────────────────────────────────────────────────
// ISLE-101 — POST /api/v1/onboarding/warehouse
// ─────────────────────────────────────────────────────────────────────────

const warehouseSchema = accountSchema
  .extend({
    hubName: z.string().min(1),
    legalBusinessName: z.string().min(1),
    trn: trnSchema,
    gctNumber: z.string().optional(),
    contactName: z.string().min(1),
    contactPhone: z.string().min(7),
    contactEmail: z.string().email().optional().or(z.literal('')),
    addressLine: z.string().min(1),
    town: z.string().min(1),
    parish: parishSchema,
    storageSqFt: z.coerce.number().int().positive(),
    loadingBayCount: z.coerce.number().int().min(0),
    operatingHours: z.string().min(1),
  })
  .and(payoutSchema);

onboardingRouter.post(
  '/warehouse',
  kycUpload.fields([{ name: 'cocjDoc', maxCount: 1 }, { name: 'trnCard', maxCount: 1 }, { name: 'proofOfAddress', maxCount: 1 }]),
  async (req, res, next) => {
    try {
      const input = warehouseSchema.parse(req.body);
      const files = (req.files ?? {}) as UploadedFiles;
      const coverageParishes = toArray(req.body.coverageParishes).filter((p) => (PARISHES as readonly string[]).includes(p));
      if (coverageParishes.length < 1) throw new HttpError(400, 'Select at least one coverage parish');
      const storageTypes = toArray(req.body.storageTypes);
      const securityControls = toArray(req.body.securityControls);

      // Read all three documents before creating anything. The business's
      // documents may be in its legal name or the contact person's.
      const names = { alternateName: input.contactName };
      const labels = { cocj: 'COCJ business registration document', trn: 'TRN card photo', address: 'Proof of address' };
      const [cocjCheck, trnCheck, addressCheck] = await Promise.all([
        verifyRequiredDocument(files, 'cocjDoc', 'business_registration', labels.cocj, input.legalBusinessName, names),
        verifyRequiredDocument(files, 'trnCard', 'trn_card', labels.trn, input.legalBusinessName, { ...names, trn: input.trn }),
        verifyRequiredDocument(files, 'proofOfAddress', 'proof_of_address', labels.address, input.legalBusinessName, {
          ...names,
          address: `${input.addressLine} ${input.town}`,
        }),
      ]);

      const result = await registerWarehouseApplicant({
        ...input,
        contactEmail: input.contactEmail || undefined,
        coverageParishes,
        storageTypes,
        securityControls,
        cocjDocUrl: requireFileUrl(files, 'cocjDoc', labels.cocj),
        trnCardUrl: requireFileUrl(files, 'trnCard', labels.trn),
        proofOfAddressUrl: requireFileUrl(files, 'proofOfAddress', labels.address),
        cocjVerificationStatus: toDocumentVerificationStatus(cocjCheck.status),
        trnCardVerificationStatus: toDocumentVerificationStatus(trnCheck.status),
        proofOfAddressVerificationStatus: toDocumentVerificationStatus(addressCheck.status),
        proofOfAddressIssuedOn: addressCheck.documentDate ? new Date(addressCheck.documentDate) : undefined,
        documentProblems: [
          ...problemsFor(DOCUMENT_LABELS.cocj, cocjCheck.problems),
          ...problemsFor(DOCUMENT_LABELS.trnCard, trnCheck.problems),
          ...problemsFor(DOCUMENT_LABELS.proofOfAddress, addressCheck.problems),
        ],
      });

      res.status(201).json({ ...result, status: 'PENDING_REVIEW' });
    } catch (err) {
      next(err);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────
// ISLE-102 — POST /api/v1/onboarding/reseller
// ─────────────────────────────────────────────────────────────────────────

const resellerSchema = accountSchema
  .extend({
    resellerType: z.enum(['INDIVIDUAL_CREATOR', 'REGISTERED_BUSINESS']),
    storeName: z.string().min(1),
    legalName: z.string().min(1),
    trn: trnSchema,
    contactPhone: z.string().min(7),
    parish: parishSchema,
    instagramHandle: z.string().optional(),
    tiktokHandle: z.string().optional(),
    primarySalesChannel: z.enum(['SOCIAL', 'WHATSAPP', 'WEBSITE', 'POP_UP']),
    defaultMarkupPercent: markupSchema,
    slaAccepted: slaAcceptedSchema,
  })
  .and(payoutSchema);

onboardingRouter.post('/reseller', kycUpload.fields([{ name: 'idDoc', maxCount: 1 }]), async (req, res, next) => {
  try {
    const input = resellerSchema.parse(req.body);
    const files = (req.files ?? {}) as UploadedFiles;
    const targetCategories = toArray(req.body.targetCategories);
    if (targetCategories.length < 1) throw new HttpError(400, 'Select at least one target product category');

    const idDocLabel = 'Photo ID (driver’s license / passport / voter ID)';
    const idDocCheck = await verifyRequiredDocument(files, 'idDoc', 'photo_id', idDocLabel, input.fullName);

    const result = await registerResellerApplicant({
      ...input,
      targetCategories,
      idDocUrl: requireFileUrl(files, 'idDoc', idDocLabel),
      idDocHolderName: idDocCheck.extractedName ?? undefined,
      idDocExpiry: idDocCheck.expiryDate ? new Date(idDocCheck.expiryDate) : undefined,
      idDocVerificationStatus: toDocumentVerificationStatus(idDocCheck.status),
      documentProblems: problemsFor(DOCUMENT_LABELS.photoId, idDocCheck.problems),
    });

    res.status(201).json({ ...result, status: 'PENDING_REVIEW' });
  } catch (err) {
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────
// ISLE-103 — POST /api/v1/onboarding/small-vendor
// ─────────────────────────────────────────────────────────────────────────

const vendorSchema = accountSchema
  .extend({
    brandName: z.string().min(1),
    vendorCategory: z.enum(['ARTISAN', 'COTTAGE_FOOD', 'RETAIL_BOUTIQUE', 'AGRI_PROCESSOR']),
    ownerName: z.string().min(1),
    trn: trnSchema,
    whatsappNumber: z.string().min(7),
    parish: parishSchema,
    addressLine: z.string().min(1),
    primaryProductCategory: z.string().min(1),
    estimatedItemCount: z.coerce.number().int().positive(),
    fulfillmentStrategy: z.enum(['SELF_DISPATCH', 'HUB_CONSIGNMENT', 'HYBRID']),
    pickupAddress: z.string().optional(),
    slaAccepted: slaAcceptedSchema,
  })
  .and(payoutSchema);

onboardingRouter.post('/small-vendor', kycUpload.fields([{ name: 'govId', maxCount: 1 }]), async (req, res, next) => {
  try {
    const input = vendorSchema.parse(req.body);
    const files = (req.files ?? {}) as UploadedFiles;

    const govIdLabel = 'Government ID photo';
    const govIdCheck = await verifyRequiredDocument(files, 'govId', 'photo_id', govIdLabel, input.fullName);

    const result = await registerVendorApplicant({
      ...input,
      govIdDocUrl: requireFileUrl(files, 'govId', govIdLabel),
      govIdHolderName: govIdCheck.extractedName ?? undefined,
      govIdExpiry: govIdCheck.expiryDate ? new Date(govIdCheck.expiryDate) : undefined,
      govIdVerificationStatus: toDocumentVerificationStatus(govIdCheck.status),
      documentProblems: problemsFor(DOCUMENT_LABELS.photoId, govIdCheck.problems),
    });

    res.status(201).json({ ...result, status: 'PENDING_REVIEW', reviewEta: '12-24 hrs' });
  } catch (err) {
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────
// ISLE-104 — POST /api/v1/onboarding/driver
// ─────────────────────────────────────────────────────────────────────────

const driverSchema = accountSchema
  .extend({
    trn: trnSchema,
    whatsappNumber: z.string().min(7),
    homeParish: parishSchema,
    homeTown: z.string().min(1),
    vehicleType: z.enum(SIGN_UP_VEHICLE_TYPES),
    vehicleMake: z.string().min(1),
    vehicleModel: z.string().min(1),
    vehicleYear: z.coerce.number().int().min(1980).max(new Date().getFullYear() + 1),
    licensePlate: z.string().min(1),
    hasColdBox: boolFromFormField,
    availability: z.enum(['FULL_TIME', 'PART_TIME', 'WEEKEND']),
  })
  .and(payoutSchema);

onboardingRouter.post(
  '/driver',
  kycUpload.fields([{ name: 'licensePhoto', maxCount: 1 }, { name: 'insuranceCert', maxCount: 1 }, { name: 'registrationCert', maxCount: 1 }]),
  async (req, res, next) => {
    try {
      const input = driverSchema.parse(req.body);
      const files = (req.files ?? {}) as UploadedFiles;
      const zoneParishes = toArray(req.body.zoneParishes).filter((p) => (PARISHES as readonly string[]).includes(p));
      if (zoneParishes.length < 1) throw new HttpError(400, 'Select at least one operating zone parish');

      // Name-match + expiry check against the applicant's own registered
      // name (input.fullName), and the plate on the vehicle's papers — run
      // before creating any account/profile so a rejected document never
      // gets partially onboarded.
      const [licenseCheck, insuranceCheck, registrationCheck] = await Promise.all([
        verifyRequiredDocument(files, 'licensePhoto', 'license', "Driver's license photo", input.fullName),
        // The vehicle's papers should show the plate the driver entered.
        verifyRequiredDocument(files, 'insuranceCert', 'insurance', 'Certificate of insurance', input.fullName, { plate: input.licensePlate }),
        verifyRequiredDocument(files, 'registrationCert', 'registration', 'Certificate of registration', input.fullName, { plate: input.licensePlate }),
      ]);

      const result = await registerDriverApplicant({
        ...input,
        zoneParishes,
        licensePhotoUrl: requireFileUrl(files, 'licensePhoto', "Driver's license photo"),
        licenseHolderName: licenseCheck.extractedName ?? undefined,
        licenseExpiry: licenseCheck.expiryDate ? new Date(licenseCheck.expiryDate) : undefined,
        licenseVerificationStatus: toDocumentVerificationStatus(licenseCheck.status),
        insuranceCertUrl: requireFileUrl(files, 'insuranceCert', 'Certificate of insurance'),
        insuranceHolderName: insuranceCheck.extractedName ?? undefined,
        insuranceCertExpiry: insuranceCheck.expiryDate ? new Date(insuranceCheck.expiryDate) : undefined,
        insuranceVerificationStatus: toDocumentVerificationStatus(insuranceCheck.status),
        registrationCertUrl: requireFileUrl(files, 'registrationCert', 'Certificate of registration'),
        registrationHolderName: registrationCheck.extractedName ?? undefined,
        registrationCertExpiry: registrationCheck.expiryDate ? new Date(registrationCheck.expiryDate) : undefined,
        registrationVerificationStatus: toDocumentVerificationStatus(registrationCheck.status),
        documentProblems: [
          ...problemsFor(DOCUMENT_LABELS.license, licenseCheck.problems),
          ...problemsFor(DOCUMENT_LABELS.insurance, insuranceCheck.problems),
          ...problemsFor(DOCUMENT_LABELS.registration, registrationCheck.problems),
        ],
      });

      res.status(201).json({ ...result, status: 'PENDING_REVIEW' });
    } catch (err) {
      next(err);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────
// Admin review queue — the "admin verification alert" from ISLE-101's AC,
// implemented as a pull (list pending applicants) rather than a push
// (email/Slack) since there's no notification provider wired into this
// codebase yet. TODO: wire an actual push (email/Slack webhook) once a
// provider + credentials are available — this is a reasonable interim step,
// not the final form of "alert".
// ─────────────────────────────────────────────────────────────────────────

onboardingRouter.get('/pending', requireAuth, requireCurrentAdmin, async (_req, res, next) => {
  try {
    const [warehouses, resellers, vendors, drivers] = await Promise.all([
      prisma.warehouse.findMany({
        where: { applicantStatus: 'PENDING_REVIEW' },
        select: {
          id: true,
          name: true,
          referenceId: true,
          town: true,
          parish: true,
          user: { select: { email: true, fullName: true } },
          // See driverProfile's select below for why these are surfaced.
          cocjVerificationStatus: true,
          trnCardVerificationStatus: true,
          proofOfAddressVerificationStatus: true,
          proofOfAddressIssuedOn: true,
          documentProblems: true,
        },
      }),
      prisma.resellerStore.findMany({
        where: { applicantStatus: 'PENDING_REVIEW' },
        select: {
          id: true,
          storeName: true,
          referenceId: true,
          parish: true,
          user: { select: { email: true, fullName: true } },
          // See driverProfile's select below for why these are surfaced.
          idDocHolderName: true,
          idDocVerificationStatus: true,
          documentProblems: true,
        },
      }),
      prisma.shop.findMany({
        where: { applicantStatus: 'PENDING_REVIEW' },
        select: {
          id: true,
          shopName: true,
          referenceId: true,
          parish: true,
          user: { select: { email: true, fullName: true } },
          govIdHolderName: true,
          govIdVerificationStatus: true,
          documentProblems: true,
        },
      }),
      prisma.driverProfile.findMany({
        where: { applicantStatus: 'PENDING_REVIEW' },
        select: {
          id: true,
          referenceId: true,
          homeParish: true,
          user: { select: { email: true, fullName: true } },
          // Surfaced so whoever reviews this queue can see a name-mismatch
          // flag (see onboarding.routes.ts's verifyRequiredDocument) and
          // check it against the actual uploaded document before deciding —
          // it's a flag for a human to look at, not an auto-reject.
          licenseHolderName: true,
          licenseVerificationStatus: true,
          insuranceHolderName: true,
          insuranceVerificationStatus: true,
          registrationHolderName: true,
          registrationVerificationStatus: true,
          documentProblems: true,
        },
      }),
    ]);

    res.json({
      warehouses: warehouses.map((w) => ({ type: 'warehouse', ...w })),
      resellers: resellers.map((r) => ({ type: 'reseller', ...r })),
      vendors: vendors.map((v) => ({ type: 'small-vendor', ...v })),
      drivers: drivers.map((d) => ({ type: 'driver', ...d })),
    });
  } catch (err) {
    next(err);
  }
});

const applicantTypeSchema = z.enum(['warehouse', 'reseller', 'small-vendor', 'driver']);
const decisionSchema = z
  .object({
    decision: z.enum(['APPROVED', 'REJECTED']),
    // Why — required when turning someone down, so there's always an answer
    // on record for "why was I rejected?".
    reason: z.string().trim().max(1000).optional(),
  })
  .refine((input) => input.decision === 'APPROVED' || !!input.reason, {
    message: 'A reason is required when rejecting an application',
    path: ['reason'],
  });

// One decision endpoint for all four applicant types — DRY rather than four
// near-identical approve/reject route pairs. The decision and its audit
// record (who, when, why) are one transaction.
onboardingRouter.post('/:type/:id/decision', requireAuth, requireCurrentAdmin, async (req, res, next) => {
  try {
    const type = applicantTypeSchema.parse(req.params.type);
    const id = z.string().uuid().parse(req.params.id);
    const { decision: applicantStatus, reason } = decisionSchema.parse(req.body);

    const updated = await prisma.$transaction(async (tx) => {
      const record = await (() => {
        switch (type) {
          case 'warehouse':
            return tx.warehouse.update({ where: { id }, data: { applicantStatus } });
          case 'reseller':
            return tx.resellerStore.update({ where: { id }, data: { applicantStatus } });
          case 'small-vendor':
            return tx.shop.update({ where: { id }, data: { applicantStatus } });
          case 'driver':
            // isKycApproved is what dispatch actually checks before offering
            // or assigning a job (see lib/driverEligibility.ts), so it moves
            // with the decision — approving a driver here is what lets them
            // work, and rejecting one stops them.
            return tx.driverProfile.update({ where: { id }, data: { applicantStatus, isKycApproved: applicantStatus === 'APPROVED' } });
        }
      })();
      await recordAuditEvent(
        req,
        { action: 'applicant.decision', targetType: type, targetId: id, metadata: { decision: applicantStatus, ...(reason ? { reason } : {}) } },
        tx,
      );
      return record;
    });

    res.json({ id: updated.id, applicantStatus: updated.applicantStatus });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      return next(new HttpError(404, 'Applicant not found'));
    }
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────
// Applicant KYC documents — private. Nothing here is reachable through a
// static file mount; see lib/kycDocuments.ts for how a document is addressed
// and where it lives.
// ─────────────────────────────────────────────────────────────────────────

/** Parses the (type, id, kind) a document route is addressed by and loads its stored reference. */
async function loadDocumentParams(params: Record<string, unknown>) {
  const type: ApplicantType = applicantTypeSchema.parse(params.type);
  const id = z.string().uuid().parse(params.id);
  const references = await loadDocumentReferences(type, id);
  if (!references) throw new HttpError(404, 'Applicant not found');
  return { type, id, references };
}

function requireDocumentKind(type: ApplicantType, kind: unknown): string {
  if (typeof kind !== 'string' || !documentKindsFor(type).includes(kind)) {
    throw new HttpError(404, 'Unknown document type for this applicant');
  }
  return kind;
}

// Which documents an applicant has on file — the reviewer's starting point.
// Lists kinds only, never the stored references themselves.
onboardingRouter.get('/:type/:id/documents', requireAuth, requireCurrentAdmin, async (req, res, next) => {
  try {
    const { references } = await loadDocumentParams(req.params);
    res.json(Object.entries(references).map(([kind, reference]) => ({ kind, onFile: reference !== null })));
  } catch (err) {
    next(err);
  }
});

// An admin asks to view one document and gets back a link that works on its
// own for DOCUMENT_LINK_TTL_SECONDS (an <img> or embedded PDF can't send an
// Authorization header). Every grant is audited — this, not the link's
// later use, is the access decision.
onboardingRouter.post('/:type/:id/documents/:kind/access', requireAuth, requireCurrentAdmin, async (req, res, next) => {
  try {
    const { type, id, references } = await loadDocumentParams(req.params);
    const kind = requireDocumentKind(type, req.params.kind);
    if (!resolveStoredDocument(references[kind])) throw new HttpError(404, 'No document on file');

    await recordAuditEvent(req, { action: 'kyc_document.access_granted', targetType: type, targetId: id, metadata: { kind } });
    const { token, expiresAt } = issueDocumentLink({ type, id, kind, actorId: req.user!.sub });
    res.status(201).json({ url: `${req.protocol}://${req.get('host')}/api/v1/onboarding/documents/view/${token}`, expiresAt });
  } catch (err) {
    next(err);
  }
});

// Where an access link points. No session: the signed, expiring token *is*
// the authorization. The reference is looked up again here, so a document
// deleted after a link was issued is gone immediately, not when the link
// expires.
onboardingRouter.get('/documents/view/:token', async (req, res, next) => {
  try {
    const claims = verifyDocumentLink(String(req.params.token));
    if (!claims) throw new HttpError(403, 'This document link is invalid or has expired');

    const reference = claims.renewalId
      ? (await prisma.documentRenewal.findUnique({ where: { id: claims.renewalId } }))?.reference
      : (await loadDocumentReferences(claims.type, claims.id))?.[claims.kind];
    const stored = resolveStoredDocument(reference ?? null);
    if (!stored) throw new HttpError(404, 'No document on file');

    res.sendFile(
      stored.absolutePath,
      {
        dotfiles: 'deny',
        headers: {
          'Content-Type': stored.contentType,
          'Content-Disposition': `inline; filename="${claims.kind}${stored.filename.slice(stored.filename.lastIndexOf('.'))}"`,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          // The admin console is a different origin from this API; without
          // this, helmet's default same-origin policy blocks the embed.
          'Cross-Origin-Resource-Policy': 'cross-origin',
        },
      },
      (err) => {
        if (err && !res.headersSent) next(new HttpError(404, 'No document on file'));
      },
    );
  } catch (err) {
    next(err);
  }
});

// Permanently removes one document — the deletion path for a withdrawn or
// rejected application, or a data-subject request. Audited before the file
// is touched, so a delete can't happen without a record of who asked.
onboardingRouter.delete('/:type/:id/documents/:kind', requireAuth, requireCurrentAdmin, async (req, res, next) => {
  try {
    const { type, id, references } = await loadDocumentParams(req.params);
    const kind = requireDocumentKind(type, req.params.kind);
    if (!references[kind]) throw new HttpError(404, 'No document on file');

    await recordAuditEvent(req, { action: 'kyc_document.deleted', targetType: type, targetId: id, metadata: { kind } });
    await deleteDocument(type, id, kind, references[kind]);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
