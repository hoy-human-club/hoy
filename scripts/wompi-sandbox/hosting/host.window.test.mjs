import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { build } from './host.mjs';
import { createPilot } from '../../../server/wompi-test-pilot.mjs';

// Covers the three cases the independent review of #177 found untested:
// 1. a signed checkout link never outlives the service's close time,
// 2. live public and integrity keys are refused (the private key is already covered in host.test.mjs),
// 3. a transaction that is PENDING can later be recorded as APPROVED, once.
const configuration = {
  RAILWAY_PROJECT_ID:'47b41e1d-b201-4da2-9b16-df8636fa136c',
  RAILWAY_ENVIRONMENT_ID:'4cadfc14-06a0-4d84-8df5-d075acbb1f2e',
  RAILWAY_SERVICE_ID:'994827c5-6e6d-44bb-afba-c96f6a44a5f2',
  RAILWAY_ENVIRONMENT_NAME:'wompi-sandbox',
  APP_URL:'https://fixture.up.railway.app',
  RAILWAY_PUBLIC_DOMAIN:'fixture.up.railway.app',
  TEST_GATE_PASSPHRASE:'p'.repeat(48),
  COOKIE_SIGNING_SECRET:'s'.repeat(48),
  WOMPI_TEST_OPERATOR_APPROVED:'a'.repeat(48),
  WOMPI_TEST_OPERATOR_DECLINED:'d'.repeat(48),
  WOMPI_SANDBOX_PUBLIC_KEY:'pub_test_fixture0123456789',
  WOMPI_SANDBOX_PRIVATE_KEY:'prv_test_fixture0123456789',
  WOMPI_SANDBOX_INTEGRITY_SECRET:'test_integrity_fixture0123456789',
};
const start = 1_800_000_000_000;

async function open(closeInMs, request, clock = { at: start }) {
  const cfg = { ...configuration, WOMPI_TEST_CLOSE_AT: new Date(start + closeInMs).toISOString() };
  const { server, db } = await build(cfg, { now: () => clock.at, request });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const gate = await fetch(base + '/test-gate', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ passphrase: cfg.TEST_GATE_PASSPHRASE }) });
  const cookie = gate.headers.get('set-cookie').split(';')[0];
  const permit = { cookie, authorization: 'Bearer ' + cfg.WOMPI_TEST_OPERATOR_APPROVED };
  const post = (name, body) => fetch(base + '/api/test/wompi/' + name, {
    method: 'POST', headers: { origin: cfg.APP_URL, 'content-type': 'application/json', ...permit }, body: JSON.stringify(body) });
  const close = () => { server.closeAllConnections(); server.close(); db.close(); };
  return { cfg, post, close };
}

test('a signed checkout link never expires after the service closes', async () => {
  // Through the host: the last-15-minutes guard keeps every signed link inside the window.
  const clock = { at: start };
  const host = await open(20 * 60 * 1000, undefined, clock);
  try {
    const close = Date.parse(host.cfg.WOMPI_TEST_CLOSE_AT);
    clock.at = close - 15 * 60 * 1000 - 1;
    const res = await host.post('start', {});
    assert.equal(res.status, 201);
    const expires = Date.parse(new URL((await res.json()).checkout).searchParams.get('expiration-time'));
    assert.ok(expires <= close);
    clock.at = close - 15 * 60 * 1000 + 1;
    assert.equal((await host.post('start', {})).status, 404);
  } finally { host.close(); }

  // The pilot's own cap, which still holds if the host guard is ever loosened.
  const db = new DatabaseSync(':memory:');
  try {
    const close = start + 5 * 60 * 1000;
    const pilot = createPilot({ environment: 'test', testGateOn: true, db, origin: 'https://fixture.up.railway.app',
      publicKey: configuration.WOMPI_SANDBOX_PUBLIC_KEY, privateKey: configuration.WOMPI_SANDBOX_PRIVATE_KEY,
      integrityKey: configuration.WOMPI_SANDBOX_INTEGRITY_SECRET, now: () => start, expiresNoLater: close,
      identify: async () => 'fixture-approval' });
    const http = createServer((req, res) => void pilot(req, res));
    await new Promise(r => http.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch('http://127.0.0.1:' + http.address().port + '/api/test/wompi/start', { method: 'POST',
        headers: { origin: 'https://fixture.up.railway.app', 'content-type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 201);
      assert.equal(new URL((await res.json()).checkout).searchParams.get('expiration-time'), new Date(close).toISOString());
    } finally { http.closeAllConnections(); http.close(); }
  } finally { db.close(); }
});

test('live public and integrity keys are refused, as the private key already is', async () => {
  const cfg = { ...configuration, WOMPI_TEST_CLOSE_AT: new Date(start + 1800000).toISOString() };
  for (const overrides of [
    { WOMPI_SANDBOX_PUBLIC_KEY: 'pub_prod_fixture0123456789' },
    { WOMPI_SANDBOX_PUBLIC_KEY: 'pub_test_' },
    { WOMPI_SANDBOX_INTEGRITY_SECRET: 'prod_integrity_fixture0123456789' },
    { WOMPI_SANDBOX_INTEGRITY_SECRET: 'test_integrity_' },
    { WOMPI_SANDBOX_PUBLIC_KEY: undefined },
    { WOMPI_SANDBOX_INTEGRITY_SECRET: undefined },
  ]) {
    await assert.rejects(build({ ...cfg, ...overrides }, { now: () => start }), /sandbox configuration rejected/);
  }
});

test('a pending transaction can later be recorded as approved, exactly once', async () => {
  const seen = new Map();
  let status = 'PENDING', calls = 0;
  const t = await open(1800000, async (url) => {
    calls++;
    const id = url.pathname.split('/').at(-1);
    return Response.json({ data: { id, reference: seen.get(id), currency: 'COP', amount_in_cents: 5500000, status } });
  });
  try {
    const started = await t.post('start', {});
    seen.set('txn-pending', new URL((await started.json()).checkout).searchParams.get('reference'));
    assert.deepEqual(await (await t.post('result', { id: 'txn-pending' })).json(), { id: 'txn-pending', status: 'PENDING' });
    // Pending is not recorded: the same order can still be checked again and is not closed.
    status = 'APPROVED';
    assert.deepEqual(await (await t.post('result', { id: 'txn-pending' })).json(), { id: 'txn-pending', status: 'APPROVED' });
    assert.equal(calls, 2);
    // Now closed: the answer is replayed from memory, with no third lookup.
    assert.deepEqual(await (await t.post('result', { id: 'txn-pending' })).json(), { id: 'txn-pending', status: 'APPROVED' });
    assert.equal(calls, 2);
    // A different transaction id on the closed order is refused.
    assert.equal((await t.post('result', { id: 'txn-other' })).status, 409);
    assert.equal((await t.post('start', {})).status, 409);
  } finally { t.close(); }
});
