import { prisma } from './prisma.js';
import { isOnDisk, resolveStoredDocument, type ApplicantType } from './kycDocuments.js';
import { loadApplicant, loadUndecidedWithProblem, problemsFor, readingOf, saveApplicant, toStoredStatus, withProblems, type ApplicantDocument } from './applicantDocuments.js';
import { CHECK_UNAVAILABLE, documentServiceIsUp, verifyKycDocument, type DocumentCheckResult } from './ocrClient.js';

// Documents are read by the AI service, but nobody is turned away because
// that service is down: the document is recorded as unchecked. Every few
// minutes this checks those again — sign-up documents of applications still
// awaiting a decision, and new copies awaiting approval — so an admin sees a
// real result rather than a gap.

const INTERVAL_MS = 5 * 60_000;
const BATCH_SIZE = 20;

const FILE_MISSING = 'The file is no longer on the server, so it couldn’t be checked';

/** The check's result, 'missing' if the file is gone, or null if the service still couldn't. */
async function check(doc: ApplicantDocument, reference: string | null): Promise<DocumentCheckResult | 'missing' | null> {
  const file = resolveStoredDocument(reference);
  if (!file || !(await isOnDisk(reference))) return 'missing';
  const result = await verifyKycDocument(file.absolutePath, file.contentType, doc.type, doc.name, doc.expect);
  return result.problems.includes(CHECK_UNAVAILABLE) ? null : result;
}

/** Checks every document that was missed; returns how many now have a result. */
export async function recheckMissedDocuments(): Promise<number> {
  const [applicants, renewals] = await Promise.all([
    loadUndecidedWithProblem(CHECK_UNAVAILABLE, BATCH_SIZE),
    prisma.documentRenewal.findMany({ where: { status: 'PENDING', problems: { has: CHECK_UNAVAILABLE } }, take: BATCH_SIZE }),
  ]);
  if (applicants.length + renewals.length === 0 || !(await documentServiceIsUp())) return 0;

  let checked = 0;
  for (const applicant of applicants) {
    let problems = applicant.problems;
    for (const doc of applicant.documents) {
      if (!problems.includes(problemsFor(doc.label, [CHECK_UNAVAILABLE])[0])) continue;
      const result = await check(doc, doc.reference);
      if (!result) continue; // next time
      if (result === 'missing') {
        // Nothing to retry: say so, rather than trying forever.
        problems = withProblems(problems, doc.label, [FILE_MISSING]);
        await saveApplicant(applicant, { documentProblems: problems }, { onlyUndecided: true });
        continue;
      }
      problems = withProblems(problems, doc.label, result.problems);
      await saveApplicant(applicant, { ...doc.columns(toStoredStatus(result.status), readingOf(result)), documentProblems: problems }, { onlyUndecided: true });
      checked += 1;
    }
  }

  for (const renewal of renewals) {
    const applicant = await loadApplicant(renewal.applicantType as ApplicantType, renewal.applicantId);
    const doc = applicant?.documents.find((d) => d.kind === renewal.kind);
    if (!doc) continue;
    const result = await check(doc, renewal.reference);
    if (!result) continue;
    const where = { id: renewal.id, status: 'PENDING' as const };
    if (result === 'missing') {
      await prisma.documentRenewal.updateMany({ where, data: { problems: [FILE_MISSING] } });
      continue;
    }
    await prisma.documentRenewal.updateMany({ where, data: { verificationStatus: toStoredStatus(result.status), ...readingOf(result), problems: result.problems } });
    checked += 1;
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
