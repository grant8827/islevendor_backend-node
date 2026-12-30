import { access } from 'node:fs/promises';
import type { DocumentVerificationStatus } from '@prisma/client';
import { prisma } from './prisma.js';
import { resolveStoredDocument } from './kycDocuments.js';
import {
  CHECK_UNAVAILABLE,
  documentServiceIsUp,
  verifyKycDocument,
  type DocumentCheckResult,
  type DocumentExpectations,
  type KycDocumentType,
} from './ocrClient.js';

// Sign-up documents are read by the AI service, but a sign-up isn't turned
// away because that service is down: the document is recorded as unchecked.
// Every few minutes this checks those again, for applications still awaiting
// a decision, so an admin sees a real result rather than a gap.

const INTERVAL_MS = 5 * 60_000;
const BATCH_SIZE = 20;

const FILE_MISSING = 'The file is no longer on the server, so it couldn’t be checked';

/** What each document is called in an applicant's `documentProblems`. */
export const DOCUMENT_LABELS = {
  cocj: 'COCJ registration',
  trnCard: 'TRN card',
  proofOfAddress: 'Proof of address',
  photoId: 'Photo ID',
  license: "Driver's licence",
  insurance: 'Insurance',
  registration: 'Registration',
} as const;

/** "TRN card: The TRN doesn't match…" for each problem a check found. */
export function problemsFor(label: string, problems: string[]): string[] {
  return problems.map((p) => `${label}: ${p}`);
}

interface PendingDocument {
  label: string;
  type: KycDocumentType;
  reference: string | null;
  name: string;
  expect?: DocumentExpectations;
  /** The columns this document's result is stored in. */
  columns: (status: DocumentVerificationStatus, result: DocumentCheckResult) => Record<string, unknown>;
}

interface PendingApplicant {
  problems: string[];
  documents: PendingDocument[];
  /** Saves only while the application is still undecided. */
  save: (data: Record<string, unknown>) => Promise<unknown>;
}

const toDate = (iso: string | null) => (iso ? new Date(iso) : null);

// At sign-up an expired or out-of-date document is turned away. Here the
// application already exists, so it's recorded for the admin instead.
function toStoredStatus(status: DocumentCheckResult['status']): DocumentVerificationStatus {
  switch (status) {
    case 'verified':
      return 'VERIFIED';
    case 'name_mismatch':
      return 'NAME_MISMATCH';
    case 'details_mismatch':
    case 'stale':
      return 'DETAILS_MISMATCH';
    case 'expired':
      return 'EXPIRED';
    case 'needs_review':
      return 'NEEDS_REVIEW';
  }
}

async function loadPendingApplicants(): Promise<PendingApplicant[]> {
  const unchecked = (...labels: string[]) => ({
    applicantStatus: 'PENDING_REVIEW' as const,
    documentProblems: { hasSome: labels.flatMap((label) => problemsFor(label, [CHECK_UNAVAILABLE])) },
  });
  const user = { select: { fullName: true } };
  const L = DOCUMENT_LABELS;

  const [warehouses, resellers, shops, drivers] = await Promise.all([
    prisma.warehouse.findMany({ where: unchecked(L.cocj, L.trnCard, L.proofOfAddress), include: { user }, take: BATCH_SIZE }),
    prisma.resellerStore.findMany({ where: unchecked(L.photoId), include: { user }, take: BATCH_SIZE }),
    prisma.shop.findMany({ where: unchecked(L.photoId), include: { user }, take: BATCH_SIZE }),
    prisma.driverProfile.findMany({ where: unchecked(L.license, L.insurance, L.registration), include: { user }, take: BATCH_SIZE }),
  ]);

  return [
    ...warehouses.map((w): PendingApplicant => {
      const name = w.legalBusinessName ?? w.name;
      const alternateName = w.contactName ?? undefined;
      return {
        problems: w.documentProblems,
        save: (data) => prisma.warehouse.updateMany({ where: { id: w.id, applicantStatus: 'PENDING_REVIEW' }, data }),
        documents: [
          { label: L.cocj, type: 'business_registration', reference: w.cocjDocUrl, name, expect: { alternateName }, columns: (s) => ({ cocjVerificationStatus: s }) },
          {
            label: L.trnCard,
            type: 'trn_card',
            reference: w.trnCardUrl,
            name,
            expect: { alternateName, trn: w.trn ?? undefined },
            columns: (s) => ({ trnCardVerificationStatus: s }),
          },
          {
            label: L.proofOfAddress,
            type: 'proof_of_address',
            reference: w.proofOfAddressUrl,
            name,
            expect: { alternateName, address: [w.addressLine, w.town].filter(Boolean).join(' ') },
            columns: (s, r) => ({ proofOfAddressVerificationStatus: s, proofOfAddressIssuedOn: toDate(r.documentDate) }),
          },
        ],
      };
    }),
    ...resellers.map(
      (r): PendingApplicant => ({
        problems: r.documentProblems,
        save: (data) => prisma.resellerStore.updateMany({ where: { id: r.id, applicantStatus: 'PENDING_REVIEW' }, data }),
        documents: [
          {
            label: L.photoId,
            type: 'photo_id',
            reference: r.idDocUrl,
            name: r.user?.fullName ?? r.legalName ?? '',
            columns: (s, c) => ({ idDocVerificationStatus: s, idDocHolderName: c.extractedName, idDocExpiry: toDate(c.expiryDate) }),
          },
        ],
      }),
    ),
    ...shops.map(
      (v): PendingApplicant => ({
        problems: v.documentProblems,
        save: (data) => prisma.shop.updateMany({ where: { id: v.id, applicantStatus: 'PENDING_REVIEW' }, data }),
        documents: [
          {
            label: L.photoId,
            type: 'photo_id',
            reference: v.govIdDocUrl,
            name: v.user.fullName,
            columns: (s, c) => ({ govIdVerificationStatus: s, govIdHolderName: c.extractedName, govIdExpiry: toDate(c.expiryDate) }),
          },
        ],
      }),
    ),
    ...drivers.map((d): PendingApplicant => {
      const name = d.user.fullName;
      const expect = { plate: d.licensePlate ?? undefined };
      return {
        problems: d.documentProblems,
        save: (data) => prisma.driverProfile.updateMany({ where: { id: d.id, applicantStatus: 'PENDING_REVIEW' }, data }),
        documents: [
          {
            label: L.license,
            type: 'license',
            reference: d.licenseImageUrl,
            name,
            columns: (s, c) => ({ licenseVerificationStatus: s, licenseHolderName: c.extractedName, licenseExpiry: toDate(c.expiryDate) }),
          },
          {
            label: L.insurance,
            type: 'insurance',
            reference: d.insuranceCertUrl,
            name,
            expect,
            columns: (s, c) => ({ insuranceVerificationStatus: s, insuranceHolderName: c.extractedName, insuranceCertExpiry: toDate(c.expiryDate) }),
          },
          {
            label: L.registration,
            type: 'registration',
            reference: d.registrationCertUrl,
            name,
            expect,
            columns: (s, c) => ({ registrationVerificationStatus: s, registrationHolderName: c.extractedName, registrationCertExpiry: toDate(c.expiryDate) }),
          },
        ],
      };
    }),
  ];
}

/** Checks every document that was missed; returns how many now have a result. */
export async function recheckMissedDocuments(): Promise<number> {
  const applicants = await loadPendingApplicants();
  if (applicants.length === 0 || !(await documentServiceIsUp())) return 0;

  let checked = 0;
  for (const applicant of applicants) {
    let problems = applicant.problems;
    for (const doc of applicant.documents) {
      const missed = problemsFor(doc.label, [CHECK_UNAVAILABLE])[0];
      if (!problems.includes(missed)) continue;

      const file = resolveStoredDocument(doc.reference);
      const onDisk = file !== null && (await access(file.absolutePath).then(() => true, () => false));
      if (!file || !onDisk) {
        // Nothing to retry: say so, rather than trying forever.
        problems = problems.map((p) => (p === missed ? problemsFor(doc.label, [FILE_MISSING])[0] : p));
        await applicant.save({ documentProblems: problems });
        continue;
      }

      const result = await verifyKycDocument(file.absolutePath, file.contentType, doc.type, doc.name, doc.expect);
      if (result.problems.includes(CHECK_UNAVAILABLE)) continue; // next time

      problems = [...problems.filter((p) => p !== missed), ...problemsFor(doc.label, result.problems)];
      await applicant.save({ ...doc.columns(toStoredStatus(result.status), result), documentProblems: problems });
      checked += 1;
    }
  }
  return checked;
}

export function startDocumentRecheck() {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    recheckMissedDocuments()
      .catch((err) => console.error('[documents]', (err as Error).message))
      .finally(() => {
        running = false;
      });
  }, INTERVAL_MS);
  timer.unref();
  return timer;
}
