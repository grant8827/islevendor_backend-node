import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildPickupEmail, driverSite, emailPickupToDrivers, type PickupEmailJob } from '../src/lib/pickupEmail.js';
import { mailConfigured } from '../src/lib/mail.js';

// The "a pickup is ready" email (lib/pickupEmail.ts): the job's details and a
// way to log in — never a way to take the job from the email itself.
describe('pickup email to drivers', () => {
  const job: PickupEmailJob = {
    business: 'Kingston <Tools> & Co',
    pickup: { name: 'Main store', address: '1 Test Road', parish: 'Kingston', latitude: null, longitude: null, contactName: null, phoneNumber: null, instructions: 'Ring the bell', openingHours: null },
    window: 'Tue 2 Dec, 2:00–4:00 pm',
    deliveryParish: 'St. Andrew',
    distanceKm: '7.25',
    weightLb: '12',
    packages: 2,
    isExpress: true,
    isReturnTrip: false,
    driverFeeJmd: '1500.00',
  };

  it('carries the pickup details, the fee and a login link', () => {
    const email = buildPickupEmail(job, 'James');
    assert.match(email.subject, /Express IsleDash pickup from Kingston <Tools> & Co — J\$1,500/);
    for (const part of ['Hi James', 'Main store, 1 Test Road, Kingston', 'Tue 2 Dec, 2:00–4:00 pm', 'Ring the bell', 'St. Andrew', '7.3 km', '12.0 lb', 'Packages: 2', 'J$1,500']) {
      assert.ok(email.text.includes(part), `text has ${part}`);
    }
    assert.ok(email.text.includes(driverSite()));
    assert.match(email.text, /log in to the IsleDash app or website/i);
  });

  it('can’t be used to take the job, and escapes what businesses typed', () => {
    const email = buildPickupEmail(job, 'James');
    assert.ok(email.html.includes('Kingston &lt;Tools&gt; &amp; Co'));
    assert.ok(!email.html.includes('<Tools>'));
    const links = [...email.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(links, [driverSite()], 'the only link is the login page');
    assert.ok(!/accept/i.test(links.join(' ')));
  });

  it('says "Ready now" without a window, and leaves out what isn’t known', () => {
    const email = buildPickupEmail({ ...job, window: null, isExpress: false, distanceKm: null, weightLb: null, packages: 0, driverFeeJmd: null, pickup: null }, 'Ann');
    assert.equal(email.subject, 'IsleDash pickup from Kingston <Tools> & Co');
    assert.match(email.text, /When: Ready now/);
    assert.ok(!/Distance|Weight|Packages|You earn/.test(email.text));
  });

  it('sends nothing while email isn’t set up', async () => {
    assert.equal(mailConfigured(), false);
    assert.equal(await emailPickupToDrivers({} as never, ['x'], null, null), 0);
  });
});
