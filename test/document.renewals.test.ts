import { mkdtempSync, readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Files go to the system's temporary folder, not this project's.
const storage = mkdtempSync(path.join(os.tmpdir(), 'islevendor-renewals-'));
process.env.STORAGE_DIR = storage;
const { api, createDriver, createShop, createUser, createWarehouse, prisma, startServer } = await import('./helpers.js');
const { recheckMissedDocuments } = await import('../src/lib/documentRecheck.js');

const KYC = path.join(storage, 'private-kyc');
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe('sending in a new copy of a document', () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  let fakeAi: http.Server;
  let aiStatus = 200;
  let answer: Record<string, unknown> = {};
  type User = Awaited<ReturnType<typeof createUser>>;
  let admin: User, driver: User, stranger: User;
  let driverId: string;
  let oldLicence: string;

  before(async () => {
    fakeAi = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(aiStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'verified', extracted_name: 'TEST DRIVER', expiry_date: inDays(700), problems: [], ...answer }));
      });
    });
    await new Promise<void>((resolve) => fakeAi.listen(18001, '127.0.0.1', resolve));
    server = await startServer();
    [admin, stranger] = await Promise.all([createUser('ADMIN'), createDriver()]);
  });
  after(async () => {
    await server.close();
    fakeAi.close();
  });

  beforeEach(async () => {
    aiStatus = 200;
    answer = {};
    // Waiting copies from other tests would show up in the admin's list here.
    await prisma.documentRenewal.updateMany({ where: { status: 'PENDING' }, data: { status: 'REPLACED' } });
    driver = await createDriver();
    oldLicence = `${randomUUID()}.jpg`;
    await writeFile(path.join(KYC, oldLicence), 'old licence');
    const profile = await prisma.driverProfile.update({
      where: { userId: driver.id },
      data: {
        licenseImageUrl: `private-kyc://${oldLicence}`,
        licenseExpiry: new Date(inDays(3)),
        insuranceCertUrl: `private-kyc://${randomUUID()}.jpg`, // its file is gone
        documentProblems: ["Driver's licence: Old problem", 'Insurance: Kept'],
      },
    });
    driverId = profile.id;
  });

  async function send(user: User, address = `driver/${driverId}/license`, content = 'new licence') {
    const form = new FormData();
    form.append('document', new Blob([content], { type: 'image/jpeg' }), 'new.jpg');
    const res = await fetch(`${server.baseUrl}/api/documents/${address}`, { method: 'POST', headers: { Authorization: `Bearer ${user.token}` }, body: form });
    return { status: res.status, body: (await res.json()) as any };
  }
  const profile = () => prisma.driverProfile.findUniqueOrThrow({ where: { id: driverId } });
  const decide = (id: string, body: unknown, user = admin) => api(server, `/admin/document-renewals/${id}/decision`, { method: 'POST', token: user.token, body });
  const myDocuments = async (user: User) => (await api(server, '/documents/mine', { token: user.token })).body;

  it('shows owners their documents, and which files have to be sent again', async () => {
    const [mine] = await myDocuments(driver);
    assert.equal(mine.id, driverId);
    assert.deepEqual(mine.documents.map((d: any) => [d.kind, d.onFile, d.expiry]), [
      ['license', 'YES', inDays(3)],
      ['insurance', 'MISSING', null],
      ['registration', 'NO', null],
    ]);
    assert.ok(!JSON.stringify(mine).includes('private-kyc'));
  });

  it('keeps the one on file until an admin approves the new one', async () => {
    const sent = await send(driver);
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.equal((await profile()).licenseImageUrl, `private-kyc://${oldLicence}`);
    const alerts = await api(server, '/drivers/me/document-alerts', { token: driver.token });
    assert.equal(alerts.body.alerts[0].renewalPending, true);

    const list = await api(server, '/admin/document-renewals', { token: admin.token });
    assert.deepEqual([list.body.length, list.body[0].label, list.body[0].currentExpiry, list.body[0].expiry], [1, "Driver's licence", inDays(3), inDays(700)]);
    const link = await api(server, `/admin/document-renewals/${sent.body.id}/access`, { method: 'POST', token: admin.token });
    assert.equal(await (await fetch(link.body.url)).text(), 'new licence');

    assert.equal((await decide(sent.body.id, { decision: 'APPROVED' })).status, 200);
    const after = await profile();
    assert.notEqual(after.licenseImageUrl, `private-kyc://${oldLicence}`);
    assert.equal(after.licenseExpiry?.toISOString().slice(0, 10), inDays(700));
    assert.deepEqual(after.documentProblems, ['Insurance: Kept']);
    const files = readdirSync(KYC);
    assert.ok(!files.includes(oldLicence));
    assert.ok(files.includes(after.licenseImageUrl!.replace('private-kyc://', '')));
    // The link was for the waiting copy, which is no more.
    assert.equal((await fetch(link.body.url)).status, 404);
    assert.equal((await decide(sent.body.id, { decision: 'APPROVED' })).status, 409);
    assert.equal(await prisma.auditEvent.count({ where: { action: 'kyc_document.renewal_decided', targetId: driverId } }), 1);
  });

  it('leaves the one on file alone when the new one is rejected, and tells the owner why', async () => {
    const sent = await send(driver);
    const before = readdirSync(KYC).length;
    assert.equal((await decide(sent.body.id, { decision: 'REJECTED' })).status, 400);
    assert.equal((await decide(sent.body.id, { decision: 'REJECTED', reason: 'Too blurry' })).status, 200);
    assert.equal((await profile()).licenseImageUrl, `private-kyc://${oldLicence}`);
    assert.equal(readdirSync(KYC).length, before - 1);
    const [mine] = await myDocuments(driver);
    assert.deepEqual([mine.documents[0].latest.status, mine.documents[0].latest.reason], ['REJECTED', 'Too blurry']);
  });

  it('turns away an expired one, keeping no file', async () => {
    const before = readdirSync(KYC).length;
    answer = { status: 'expired', expiry_date: '2020-01-01' };
    const sent = await send(driver);
    assert.equal(sent.status, 400);
    assert.match(sent.body.error, /has expired/);
    assert.equal(readdirSync(KYC).length, before);
  });

  it('replaces a copy that is still waiting', async () => {
    const first = await send(driver);
    const files = readdirSync(KYC).length;
    const second = await send(driver);
    assert.equal(second.status, 201);
    assert.equal(readdirSync(KYC).length, files);
    assert.equal((await decide(first.body.id, { decision: 'APPROVED' })).status, 409);
    assert.equal((await api(server, '/admin/document-renewals', { token: admin.token })).body.length, 1);
  });

  it('needs the expiry date from the admin when it could not be read', async () => {
    answer = { status: 'needs_review', expiry_date: null, problems: ["The expiry date couldn't be read"] };
    const sent = await send(driver);
    assert.equal((await decide(sent.body.id, { decision: 'APPROVED' })).status, 400);
    assert.equal((await decide(sent.body.id, { decision: 'APPROVED', expiry: '2020-01-01' })).status, 400);
    assert.equal((await decide(sent.body.id, { decision: 'APPROVED', expiry: inDays(400) })).status, 200);
    assert.equal((await profile()).licenseExpiry?.toISOString().slice(0, 10), inDays(400));
  });

  it('checks a copy that was missed while the check service was down', async () => {
    aiStatus = 503;
    const sent = await send(driver);
    assert.equal(sent.status, 201);
    aiStatus = 200;
    assert.ok((await recheckMissedDocuments()) >= 1);
    const renewal = await prisma.documentRenewal.findUniqueOrThrow({ where: { id: sent.body.id } });
    assert.deepEqual([renewal.verificationStatus, renewal.problems, renewal.status], ['VERIFIED', [], 'PENDING']);
  });

  it('is only for the owner, and only admins decide', async () => {
    const before = readdirSync(KYC).length;
    assert.equal((await send(stranger)).status, 404);
    assert.equal((await send(driver, `driver/${driverId}/selfie`)).status, 404);
    assert.equal(readdirSync(KYC).length, before);
    assert.equal((await api(server, '/documents/mine')).status, 401);
    const sent = await send(driver);
    assert.equal((await decide(sent.body.id, { decision: 'APPROVED' }, driver)).status, 403);
    assert.equal((await api(server, '/admin/document-renewals', { token: driver.token })).status, 403);
  });

  it('works for warehouses and small vendors too', async () => {
    const [warehouseOwner, vendor] = await Promise.all([createUser('WAREHOUSE'), createUser('STORE')]);
    const warehouseId = await createWarehouse(warehouseOwner.id);
    const shopId = await createShop(vendor.id);
    // A TRN card has no expiry date to ask for.
    answer = { expiry_date: null };
    const card = await send(warehouseOwner, `warehouse/${warehouseId}/trn-card`);
    assert.equal(card.status, 201, JSON.stringify(card.body));
    assert.equal((await decide(card.body.id, { decision: 'APPROVED' })).status, 200);
    const warehouse = await prisma.warehouse.findUniqueOrThrow({ where: { id: warehouseId } });
    assert.ok(warehouse.trnCardUrl);
    assert.equal(warehouse.trnCardVerificationStatus, 'VERIFIED');

    answer = {};
    const id = await send(vendor, `small-vendor/${shopId}/photo-id`);
    assert.equal((await decide(id.body.id, { decision: 'APPROVED' })).status, 200);
    assert.ok((await prisma.shop.findUniqueOrThrow({ where: { id: shopId } })).govIdDocUrl);
  });
});
