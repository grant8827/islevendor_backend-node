import { mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Set before the app reads its environment. A few bytes in the system's
// temporary folder, which the system clears itself.
const storage = mkdtempSync(path.join(os.tmpdir(), 'islevendor-storage-'));
process.env.STORAGE_DIR = storage;
process.env.SERVE_PUBLIC_UPLOADS = 'true';
const { createUser, startServer } = await import('./helpers.js');

describe('uploaded files', () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  let token: string;

  before(async () => {
    server = await startServer();
    token = (await createUser('STORE')).token;
  });
  after(async () => {
    await server.close();
  });

  async function upload(name: string, type: string, content: string) {
    const form = new FormData();
    form.append('image', new Blob([content], { type }), name);
    return fetch(`${server.baseUrl}/api/uploads/image`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  }

  it('are kept in the storage folder and shown publicly', async () => {
    const res = await upload('mango.png', 'image/png', 'png-bytes');
    assert.equal(res.status, 201);
    const { url } = (await res.json()) as { url: string };
    assert.ok(readdirSync(path.join(storage, 'uploads')).includes(path.basename(url)));
    const image = await fetch(`${server.baseUrl}${new URL(url).pathname}`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(await image.text(), 'png-bytes');
  });

  it('never keep the extension the uploader gave them', async () => {
    const res = await upload('page.html', 'image/png', '<script>alert(1)</script>');
    const { url } = (await res.json()) as { url: string };
    assert.match(url, /\.png$/);
    assert.equal((await fetch(`${server.baseUrl}${new URL(url).pathname}`)).headers.get('content-type'), 'image/png');
  });

  it('do not expose the private documents folder', async () => {
    assert.ok(readdirSync(storage).includes('private-kyc'));
    for (const p of ['/private-kyc/', '/uploads/../private-kyc/', '/uploads/%2e%2e/private-kyc/']) {
      assert.notEqual((await fetch(`${server.baseUrl}${p}`)).status, 200);
    }
  });
});
