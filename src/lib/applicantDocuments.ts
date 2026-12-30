import type { DocumentVerificationStatus, Prisma, PrismaClient } from '@prisma/client';
import { prisma } from './prisma.js';
import type { ApplicantType } from './kycDocuments.js';
import type { DocumentCheckResult, DocumentExpectations, KycDocumentType } from './ocrClient.js';

// What each applicant's documents are called, what they're checked against
// and which columns the result goes in — for the documents someone checks
// after sign-up (lib/documentRecheck.ts, modules/documents).

type Db = PrismaClient | Prisma.TransactionClient;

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

/** `problems` with everything about one document replaced. */
export function withProblems(problems: string[], label: string, replacement: string[]): string[] {
  return [...problems.filter((p) => !p.startsWith(`${label}: `)), ...problemsFor(label, replacement)];
}

/** What was read off a document. */
export interface DocumentReading {
  holderName: string | null;
  expiry: Date | null;
  issuedOn: Date | null;
}

export function readingOf(result: DocumentCheckResult): DocumentReading {
  const toDate = (iso: string | null) => (iso ? new Date(iso) : null);
  return { holderName: result.extractedName, expiry: toDate(result.expiryDate), issuedOn: toDate(result.documentDate) };
}

// Sign-up turns an expired or out-of-date document away. Once there's a
// record already, it's kept for the admin to see instead.
export function toStoredStatus(status: DocumentCheckResult['status']): DocumentVerificationStatus {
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

export interface ApplicantDocument {
  /** As in lib/kycDocuments.ts. */
  kind: string;
  label: string;
  type: KycDocumentType;
  reference: string | null;
  referenceColumn: string;
  /** When the one on file runs out; undefined for a document that doesn't. */
  expiry?: Date | null;
  name: string;
  expect?: DocumentExpectations;
  /** The columns a check of this document is stored in. */
  columns: (status: DocumentVerificationStatus, reading: DocumentReading) => Record<string, unknown>;
}

export interface Applicant {
  type: ApplicantType;
  id: string;
  ownerId: string | null;
  name: string;
  problems: string[];
  documents: ApplicantDocument[];
}

const include = { user: { select: { fullName: true } } } as const;
const L = DOCUMENT_LABELS;

function fromWarehouse(w: Prisma.WarehouseGetPayload<{ include: typeof include }>): Applicant {
  const name = w.legalBusinessName ?? w.name;
  // A business's documents may be in its own name or the contact person's.
  const alternateName = w.contactName ?? undefined;
  return {
    type: 'warehouse',
    id: w.id,
    ownerId: w.userId,
    name: w.name,
    problems: w.documentProblems,
    documents: [
      {
        kind: 'cocj', label: L.cocj, type: 'business_registration', reference: w.cocjDocUrl, referenceColumn: 'cocjDocUrl', name,
        expect: { alternateName },
        columns: (s) => ({ cocjVerificationStatus: s }),
      },
      {
        kind: 'trn-card', label: L.trnCard, type: 'trn_card', reference: w.trnCardUrl, referenceColumn: 'trnCardUrl', name,
        expect: { alternateName, trn: w.trn ?? undefined },
        columns: (s) => ({ trnCardVerificationStatus: s }),
      },
      {
        kind: 'proof-of-address', label: L.proofOfAddress, type: 'proof_of_address', reference: w.proofOfAddressUrl, referenceColumn: 'proofOfAddressUrl', name,
        expect: { alternateName, address: [w.addressLine, w.town].filter(Boolean).join(' ') },
        columns: (s, r) => ({ proofOfAddressVerificationStatus: s, proofOfAddressIssuedOn: r.issuedOn }),
      },
    ],
  };
}

function fromReseller(r: Prisma.ResellerStoreGetPayload<{ include: typeof include }>): Applicant {
  return {
    type: 'reseller',
    id: r.id,
    ownerId: r.userId,
    name: r.storeName,
    problems: r.documentProblems,
    documents: [
      {
        kind: 'photo-id', label: L.photoId, type: 'photo_id', reference: r.idDocUrl, referenceColumn: 'idDocUrl', expiry: r.idDocExpiry,
        name: r.user?.fullName ?? r.legalName ?? '',
        columns: (s, d) => ({ idDocVerificationStatus: s, idDocHolderName: d.holderName, idDocExpiry: d.expiry }),
      },
    ],
  };
}

function fromShop(v: Prisma.ShopGetPayload<{ include: typeof include }>): Applicant {
  return {
    type: 'small-vendor',
    id: v.id,
    ownerId: v.userId,
    name: v.shopName,
    problems: v.documentProblems,
    documents: [
      {
        kind: 'photo-id', label: L.photoId, type: 'photo_id', reference: v.govIdDocUrl, referenceColumn: 'govIdDocUrl', expiry: v.govIdExpiry,
        name: v.user.fullName,
        columns: (s, d) => ({ govIdVerificationStatus: s, govIdHolderName: d.holderName, govIdExpiry: d.expiry }),
      },
    ],
  };
}

function fromDriver(d: Prisma.DriverProfileGetPayload<{ include: typeof include }>): Applicant {
  const name = d.user.fullName;
  // The vehicle's papers should show the plate the driver entered.
  const expect = { plate: d.licensePlate ?? undefined };
  return {
    type: 'driver',
    id: d.id,
    ownerId: d.userId,
    name,
    problems: d.documentProblems,
    documents: [
      {
        kind: 'license', label: L.license, type: 'license', reference: d.licenseImageUrl, referenceColumn: 'licenseImageUrl', expiry: d.licenseExpiry, name,
        columns: (s, r) => ({ licenseVerificationStatus: s, licenseHolderName: r.holderName, licenseExpiry: r.expiry }),
      },
      {
        kind: 'insurance', label: L.insurance, type: 'insurance', reference: d.insuranceCertUrl, referenceColumn: 'insuranceCertUrl', expiry: d.insuranceCertExpiry, name, expect,
        columns: (s, r) => ({ insuranceVerificationStatus: s, insuranceHolderName: r.holderName, insuranceCertExpiry: r.expiry }),
      },
      {
        kind: 'registration', label: L.registration, type: 'registration', reference: d.registrationCertUrl, referenceColumn: 'registrationCertUrl', expiry: d.registrationCertExpiry, name, expect,
        columns: (s, r) => ({ registrationVerificationStatus: s, registrationHolderName: r.holderName, registrationCertExpiry: r.expiry }),
      },
    ],
  };
}

/** One applicant and their documents, or null. A warehouse's own house store isn't an applicant. */
export async function loadApplicant(type: ApplicantType, id: string, db: Db = prisma): Promise<Applicant | null> {
  switch (type) {
    case 'warehouse': {
      const row = await db.warehouse.findUnique({ where: { id }, include });
      return row && fromWarehouse(row);
    }
    case 'reseller': {
      const row = await db.resellerStore.findFirst({ where: { id, houseWarehouseId: null }, include });
      return row && fromReseller(row);
    }
    case 'small-vendor': {
      const row = await db.shop.findUnique({ where: { id }, include });
      return row && fromShop(row);
    }
    case 'driver': {
      const row = await db.driverProfile.findUnique({ where: { id }, include });
      return row && fromDriver(row);
    }
  }
}

/** Everything a user applied with. Warehouse staff own nothing, so they get nothing. */
export async function loadApplicantsOwnedBy(userId: string): Promise<Applicant[]> {
  const where = { userId };
  const [drivers, warehouses, resellers, shops] = await Promise.all([
    prisma.driverProfile.findMany({ where, include }),
    prisma.warehouse.findMany({ where, include, orderBy: { name: 'asc' } }),
    prisma.resellerStore.findMany({ where: { ...where, houseWarehouseId: null }, include }),
    prisma.shop.findMany({ where, include, orderBy: { shopName: 'asc' } }),
  ]);
  return [...drivers.map(fromDriver), ...warehouses.map(fromWarehouse), ...resellers.map(fromReseller), ...shops.map(fromShop)];
}

/** Undecided applicants with any of these exact problems on any document. */
export async function loadUndecidedWithProblem(problem: string, take: number): Promise<Applicant[]> {
  const where = (...labels: string[]) => ({
    applicantStatus: 'PENDING_REVIEW' as const,
    documentProblems: { hasSome: labels.flatMap((label) => problemsFor(label, [problem])) },
  });
  const [warehouses, resellers, shops, drivers] = await Promise.all([
    prisma.warehouse.findMany({ where: where(L.cocj, L.trnCard, L.proofOfAddress), include, take }),
    prisma.resellerStore.findMany({ where: where(L.photoId), include, take }),
    prisma.shop.findMany({ where: where(L.photoId), include, take }),
    prisma.driverProfile.findMany({ where: where(L.license, L.insurance, L.registration), include, take }),
  ]);
  return [...warehouses.map(fromWarehouse), ...resellers.map(fromReseller), ...shops.map(fromShop), ...drivers.map(fromDriver)];
}

/** Writes document columns to an applicant's record; `onlyUndecided` skips one an admin has since decided. */
export async function saveApplicant(applicant: Pick<Applicant, 'type' | 'id'>, data: Record<string, unknown>, opts: { onlyUndecided?: boolean; db?: Db } = {}) {
  const db = opts.db ?? prisma;
  const where = { id: applicant.id, ...(opts.onlyUndecided ? { applicantStatus: 'PENDING_REVIEW' as const } : {}) };
  switch (applicant.type) {
    case 'warehouse':
      return db.warehouse.updateMany({ where, data });
    case 'reseller':
      return db.resellerStore.updateMany({ where, data });
    case 'small-vendor':
      return db.shop.updateMany({ where, data });
    case 'driver':
      return db.driverProfile.updateMany({ where, data });
  }
}
