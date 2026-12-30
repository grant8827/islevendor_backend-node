import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { Prisma, type DocumentRenewal } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { recordAuditEvent } from '../../lib/audit.js';
import { deleteStoredFile, isOnDisk, issueDocumentLink, resolveStoredDocument, type ApplicantType } from '../../lib/kycDocuments.js';
import { loadApplicant, loadApplicantsOwnedBy, readingOf, saveApplicant, toStoredStatus, withProblems, type Applicant, type ApplicantDocument } from '../../lib/applicantDocuments.js';
import { verifyKycDocument } from '../../lib/ocrClient.js';
import { requireAuth } from '../../middleware/auth.js';
import { HttpError } from '../../middleware/errorHandler.js';
import { kycUpload } from '../uploads/uploads.routes.js';

// Sending in a new copy of a sign-up document — a renewed licence or
// insurance, or one that has to be sent again. The AI service reads it, an
// admin approves it, and only then does it replace the one on file.

export const documentsRouter = Router();
documentsRouter.use(requireAuth);

const isoDate = (d: Date | null | undefined) => d?.toISOString().slice(0, 10) ?? null;
const documentParams = z.object({ type: z.enum(['warehouse', 'reseller', 'small-vendor', 'driver']), id: z.string().uuid(), kind: z.string() });

/** What the owner sees of a copy they sent. */
const ownRenewalView = (r: DocumentRenewal) => ({ id: r.id, status: r.status, sentAt: r.createdAt, decidedAt: r.decidedAt, reason: r.reason });

// GET /api/documents/mine — each thing the user applied as, its documents,
// and the latest copy sent for each.
documentsRouter.get('/mine', async (req, res, next) => {
  try {
    const applicants = await loadApplicantsOwnedBy(req.user!.sub);
    const renewals = await prisma.documentRenewal.findMany({
      where: { applicantId: { in: applicants.map((a) => a.id) }, status: { not: 'REPLACED' } },
      orderBy: { createdAt: 'desc' },
    });
    res.json(
      await Promise.all(
        applicants.map(async (a) => ({
          type: a.type,
          id: a.id,
          name: a.name,
          documents: await Promise.all(
            a.documents.map(async (d) => {
              const latest = renewals.find((r) => r.applicantType === a.type && r.applicantId === a.id && r.kind === d.kind);
              return {
                kind: d.kind,
                label: d.label,
                // Sent before, but the file is gone: it has to be sent again.
                onFile: d.reference === null ? 'NO' : (await isOnDisk(d.reference)) ? 'YES' : 'MISSING',
                expiry: isoDate(d.expiry),
                latest: latest ? ownRenewalView(latest) : null,
              };
            }),
          ),
        })),
      ),
    );
  } catch (err) {
    next(err);
  }
});

interface OwnedDocument {
  applicant: Applicant;
  doc: ApplicantDocument;
}

// Checked before the file is accepted, so nobody can fill the disk with
// files for an account that isn't theirs.
async function requireOwnDocument(req: Request, res: Response, next: NextFunction) {
  try {
    const { type, id, kind } = documentParams.parse(req.params);
    const applicant = await loadApplicant(type, id);
    // The same answer whether it doesn't exist or isn't theirs.
    if (!applicant || applicant.ownerId !== req.user!.sub) throw new HttpError(404, 'Not found');
    const doc = applicant.documents.find((d) => d.kind === kind);
    if (!doc) throw new HttpError(404, 'Unknown document type');
    res.locals.owned = { applicant, doc } satisfies OwnedDocument;
    next();
  } catch (err) {
    next(err);
  }
}

documentsRouter.post('/:type/:id/:kind', requireOwnDocument, kycUpload.single('document'), async (req, res, next) => {
  const reference = req.file ? `private-kyc://${req.file.filename}` : null;
  try {
    const { applicant, doc } = res.locals.owned as OwnedDocument;
    if (!req.file || !reference) throw new HttpError(400, 'Choose a file to upload');

    const result = await verifyKycDocument(req.file.path, req.file.mimetype, doc.type, doc.name, doc.expect);
    // Same rule as sign-up: only a plain date failure is turned away.
    if (result.status === 'expired') throw new HttpError(400, `${doc.label}: this one has expired — upload a current one.`);
    if (result.status === 'stale') throw new HttpError(400, `${doc.label}: this one is more than 3 months old — upload one issued in the last 3 months.`);

    const address = { applicantType: applicant.type, applicantId: applicant.id, kind: doc.kind };
    const { created, replaced } = await prisma.$transaction(async (tx) => {
      const waiting = await tx.documentRenewal.findMany({ where: { ...address, status: 'PENDING' } });
      await tx.documentRenewal.updateMany({ where: { id: { in: waiting.map((w) => w.id) }, status: 'PENDING' }, data: { status: 'REPLACED', reference: null } });
      const row = await tx.documentRenewal.create({
        data: { ...address, reference, verificationStatus: toStoredStatus(result.status), ...readingOf(result), problems: result.problems, uploadedBy: req.user!.sub },
      });
      return { created: row, replaced: waiting };
    });
    // Saved by now: a leftover file mustn't fail the upload (the catch below removes the new one).
    for (const r of replaced) await deleteStoredFile(r.reference).catch((err) => console.error('[documents] Couldn’t delete a replaced file:', (err as Error).message));
    res.status(201).json(ownRenewalView(created));
  } catch (err) {
    // Nothing refers to this file, so don't keep someone's ID lying around.
    await deleteStoredFile(reference).catch(() => {});
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return next(new HttpError(409, 'Another copy was just sent — refresh and try again'));
    }
    next(err);
  }
});

// ── Admin ───────────────────────────────────────────────────────────────────

const decisionSchema = z
  .object({
    decision: z.enum(['APPROVED', 'REJECTED']),
    reason: z.string().trim().max(1000).optional(),
    // Read off the document by the admin, when the check couldn't or got it wrong.
    expiry: z.string().date().optional(),
  })
  .refine((d) => d.decision === 'APPROVED' || !!d.reason, { message: 'A reason is required when rejecting a document', path: ['reason'] });

/** Mounted on the admin router, which already requires a current administrator. */
export function registerDocumentRenewalRoutes(adminRouter: Router) {
  adminRouter.get('/document-renewals', async (_req, res, next) => {
    try {
      const rows = await prisma.documentRenewal.findMany({ where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: 100 });
      const items = await Promise.all(
        rows.map(async (r) => {
          const applicant = await loadApplicant(r.applicantType as ApplicantType, r.applicantId);
          const doc = applicant?.documents.find((d) => d.kind === r.kind);
          if (!applicant || !doc) return null; // the account has been deleted
          return {
            id: r.id,
            type: applicant.type,
            applicantId: applicant.id,
            name: applicant.name,
            kind: r.kind,
            label: doc.label,
            expires: doc.expiry !== undefined,
            currentExpiry: isoDate(doc.expiry),
            verificationStatus: r.verificationStatus,
            holderName: r.holderName,
            expiry: isoDate(r.expiry),
            problems: r.problems,
            sentAt: r.createdAt,
          };
        }),
      );
      res.json(items.filter((i) => i !== null));
    } catch (err) {
      next(err);
    }
  });

  const loadPending = async (id: unknown) => {
    const renewal = await prisma.documentRenewal.findUnique({ where: { id: z.string().uuid().parse(id) } });
    if (!renewal) throw new HttpError(404, 'Document not found');
    if (renewal.status !== 'PENDING') throw new HttpError(409, 'This document has already been decided or replaced');
    return renewal;
  };

  adminRouter.post('/document-renewals/:id/access', async (req, res, next) => {
    try {
      const renewal = await loadPending(req.params.id);
      if (!resolveStoredDocument(renewal.reference)) throw new HttpError(404, 'No document on file');
      const type = renewal.applicantType as ApplicantType;
      await recordAuditEvent(req, { action: 'kyc_document.access_granted', targetType: type, targetId: renewal.applicantId, metadata: { kind: renewal.kind, renewalId: renewal.id } });
      const { token, expiresAt } = issueDocumentLink({ type, id: renewal.applicantId, kind: renewal.kind, renewalId: renewal.id, actorId: req.user!.sub });
      res.status(201).json({ url: `${req.protocol}://${req.get('host')}/api/v1/onboarding/documents/view/${token}`, expiresAt });
    } catch (err) {
      next(err);
    }
  });

  adminRouter.post('/document-renewals/:id/decision', async (req, res, next) => {
    try {
      const input = decisionSchema.parse(req.body);
      const renewal = await loadPending(req.params.id);
      const type = renewal.applicantType as ApplicantType;
      const approved = input.decision === 'APPROVED';

      const noLongerNeeded = await prisma.$transaction(async (tx) => {
        const applicant = await loadApplicant(type, renewal.applicantId, tx);
        const doc = applicant?.documents.find((d) => d.kind === renewal.kind);
        if (!applicant || !doc) throw new HttpError(404, 'This account no longer exists');

        const expiry = doc.expiry === undefined ? null : input.expiry ? new Date(input.expiry) : renewal.expiry;
        if (approved) {
          if (!(await isOnDisk(renewal.reference))) throw new HttpError(409, 'The file is no longer on the server — reject this and ask for it again');
          if (doc.expiry !== undefined && !expiry) throw new HttpError(400, 'Enter the expiry date shown on the document');
          if (expiry && isoDate(expiry)! < isoDate(new Date())!) throw new HttpError(400, 'This document has expired');
        }

        // The status condition decides a race: two admins, or the owner
        // sending another copy, can't both go through.
        const claimed = await tx.documentRenewal.updateMany({
          where: { id: renewal.id, status: 'PENDING' },
          data: { status: input.decision, reference: null, expiry, decidedAt: new Date(), decidedBy: req.user!.sub, reason: input.reason ?? null },
        });
        if (!claimed.count) throw new HttpError(409, 'This document has already been decided or replaced');

        if (approved) {
          const reading = { holderName: renewal.holderName, expiry, issuedOn: renewal.issuedOn };
          await saveApplicant(
            applicant,
            {
              ...doc.columns(renewal.verificationStatus, reading),
              [doc.referenceColumn]: renewal.reference,
              documentProblems: withProblems(applicant.problems, doc.label, renewal.problems),
            },
            { db: tx },
          );
        }
        await recordAuditEvent(
          req,
          { action: 'kyc_document.renewal_decided', targetType: type, targetId: applicant.id, metadata: { kind: doc.kind, decision: input.decision, ...(input.reason ? { reason: input.reason } : {}) } },
          tx,
        );
        return approved ? doc.reference : renewal.reference;
      });

      // Decided and saved; a leftover file isn't worth failing over.
      await deleteStoredFile(noLongerNeeded).catch((err) => console.error('[documents] Couldn’t delete a replaced file:', (err as Error).message));
      res.json({ id: renewal.id, status: input.decision });
    } catch (err) {
      next(err);
    }
  });
}
