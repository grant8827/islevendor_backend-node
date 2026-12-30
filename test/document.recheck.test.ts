import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { recheckMissedDocuments } from '../src/lib/documentRecheck.js';
import { PRIVATE_KYC_DIR } from '../src/modules/uploads/uploads.routes.js';
import { prisma, startServer, type TestServer } from './helpers.js';

// A sign-up goes ahead when the AI service is down; the documents it missed
// are checked once it's back, and the reasons are kept for the admin.
describe('documents missed while the check service was down', () => {
  const UNAVAILABLE = 'The document check service was unavailable';
  let server: TestServer;
  let fakeAi: http.Server;
  let httpStatus = 200;
  let answers: Record<string, Record<string, unknown>> = {};
  let received: Record<string, string> = {};
  const files: string[] = [];

  before(async () => {
    fakeAi = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk.toString('latin1')));
      req.on('end', () => {
        const type = body.match(/name="document_type"\r\n\r\n([^\r]*)/)?.[1] ?? '';
        if (type) received[type] = body;
        res.writeHead(httpStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'verified', extracted_name: 'ANDRE CLARKE', expiry_date: '2031-05-01', problems: [], ...answers[type] }));
      });
    });
    await new Promise<void>((resolve) => fakeAi.listen(18001, '127.0.0.1', resolve));
    server = await startServer();
  });

  after(async () => {
    await Promise.all(files.map((f) => rm(f, { force: true })));
    await server.close();
    fakeAi.close();
  });

  beforeEach(async () => {
    // Applications other tests left waiting would be rechecked here too.
    for (const model of [prisma.driverProfile, prisma.shop, prisma.resellerStore, prisma.warehouse]) {
      await (model as typeof prisma.shop).updateMany({ data: { documentProblems: [] } });
    }
    httpStatus = 200;
    answers = {};
    received = {};
  });

  async function signUpDriver() {
    const email = `drv-${randomUUID()}@islevendor.test`;
    const form = new FormData();
    const fields: Record<string, string> = {
      email, password: 'Passw0rd!', fullName: 'Andre Clarke', phoneNumber: '8765550123', trn: '123-456-789', whatsappNumber: '8765550123',
      homeParish: 'St. Andrew', homeTown: 'Liguanea', vehicleType: 'SEDAN', vehicleMake: 'Toyota', vehicleModel: 'Axio', vehicleYear: '2018',
      licensePlate: 'PG1234', hasColdBox: 'false', availability: 'FULL_TIME', zoneParishes: 'St. Andrew', payoutMethod: 'LYNK_WALLET', lynkWalletId: '@andre',
    };
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    for (const name of ['licensePhoto', 'insuranceCert', 'registrationCert']) {
      form.append(name, new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), `${name}.pdf`);
    }
    const res = await fetch(`${server.baseUrl}/api/v1/onboarding/driver`, { method: 'POST', body: form });
    assert.equal(res.status, 201, await res.clone().text());
    const driver = await prisma.driverProfile.findFirstOrThrow({ where: { user: { email } } });
    for (const url of [driver.licenseImageUrl, driver.insuranceCertUrl, driver.registrationCertUrl]) {
      files.push(path.join(PRIVATE_KYC_DIR, url!.replace('private-kyc://', '')));
    }
    return driver;
  }
  const reload = (id: string) => prisma.driverProfile.findUniqueOrThrow({ where: { id } });

  it('keeps the reasons a driver document was flagged', async () => {
    answers.registration = { status: 'details_mismatch', problems: ["This doesn't look like a vehicle registration certificate"] };
    const driver = await signUpDriver();
    assert.equal(driver.registrationVerificationStatus, 'DETAILS_MISMATCH');
    assert.deepEqual(driver.documentProblems, ["Registration: This doesn't look like a vehicle registration certificate"]);
  });

  it('checks missed documents once the service is back', async () => {
    httpStatus = 503;
    const driver = await signUpDriver();
    assert.equal(driver.licenseVerificationStatus, 'NEEDS_REVIEW');
    assert.equal(driver.documentProblems.length, 3);

    // Still down: nothing changes.
    assert.equal(await recheckMissedDocuments(), 0);
    assert.equal((await reload(driver.id)).documentProblems.length, 3);

    httpStatus = 200;
    received = {};
    answers.insurance = { status: 'expired', expiry_date: '2020-01-01', problems: ['Expired on 2020-01-01'] };
    assert.equal(await recheckMissedDocuments(), 3);
    const after = await reload(driver.id);
    assert.equal(after.licenseVerificationStatus, 'VERIFIED');
    assert.equal(after.licenseHolderName, 'ANDRE CLARKE');
    assert.equal(after.licenseExpiry?.toISOString().slice(0, 10), '2031-05-01');
    assert.equal(after.insuranceVerificationStatus, 'EXPIRED');
    assert.deepEqual(after.documentProblems, ['Insurance: Expired on 2020-01-01']);
    assert.match(received.registration, /name="expected_plate"\r\n\r\nPG1234/);

    // Done: not checked again.
    assert.equal(await recheckMissedDocuments(), 0);
  });

  it('leaves a decided application alone', async () => {
    httpStatus = 503;
    const driver = await signUpDriver();
    await prisma.driverProfile.update({ where: { id: driver.id }, data: { applicantStatus: 'APPROVED' } });
    httpStatus = 200;
    assert.equal(await recheckMissedDocuments(), 0);
    assert.equal((await reload(driver.id)).licenseVerificationStatus, 'NEEDS_REVIEW');
  });

  it('says so when the file is gone, instead of retrying forever', async () => {
    httpStatus = 503;
    const driver = await signUpDriver();
    await rm(path.join(PRIVATE_KYC_DIR, driver.licenseImageUrl!.replace('private-kyc://', '')));
    httpStatus = 200;
    assert.equal(await recheckMissedDocuments(), 2);
    const { documentProblems } = await reload(driver.id);
    assert.equal(documentProblems.length, 1);
    assert.match(documentProblems[0], /^Driver's licence: The file is no longer on the server/);
  });

  it('does not retry a file the service cannot open', async () => {
    httpStatus = 500;
    const driver = await signUpDriver();
    assert.ok(driver.documentProblems.every((p) => !p.includes(UNAVAILABLE)));
    httpStatus = 200;
    assert.equal(await recheckMissedDocuments(), 0);
  });
});
