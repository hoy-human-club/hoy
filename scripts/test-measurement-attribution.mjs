// Server conversion events, website half: the optional `measurement` block (src/measurement/attribution.ts), the sign-up
// flag (an older API gets no block) and the checkout body. Bundles the TypeScript with esbuild, no browser.
// Run: node scripts/test-measurement-attribution.mjs
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'hoy-measure-'));
const results = [];
async function test(name, fn) { try { await fn(); results.push(['ok  ', name]); } catch (e) { results.push(['FAIL', name, e]); } }

try {
  const file = join(dir, 'm.mjs');
  await build({
    stdin: { contents: `export * from './src/measurement/attribution';
export * from './src/measurement/choice';
export { parseSignupConfig, consentReadFrom, signupBody, enrolmentBody } from './src/auth/companyOsIdentity';
export { startCheckout } from './src/modules/customer/booking/onlinePayment';`, resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'esm', outfile: file, logLevel: 'silent', jsx: 'automatic',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl', '.jpg': 'dataurl' },
  });
  const M = await import(pathToFileURL(file));

  const FBP = 'fb.1.1700000000000.123456789';
  const FBC = 'fb.1.1700000000000.AbCdEf_GhI';   // case matters
  const set = ({ choice, cookie = '', search = '', ua = 'Mozilla/5.0 (Test)' } = {}) => {
    const store = new Map(choice ? [[M.CHOICE_KEY, choice]] : []);
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    globalThis.document = { cookie };
    globalThis.window = { location: { origin: 'https://hoy.example', search } };
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent: ua }, configurable: true });
  };
  const form = { name: 'Ana Perez', whatsapp: '300 123 4567', ecName: '', ecPhone: '', accepted: true };
  const cfg = (extra = {}) => M.parseSignupConfig({ enabled: true, consents: [{ document: 'terms', version: '3' }], personFields: ['name', 'phone'], facetFields: [], ...extra });

  await test('no stored choice, "no", or an unknown value: no block', () => {
    for (const choice of [undefined, 'no', 'maybe']) { set({ choice, cookie: `_fbp=${FBP}` }); assert.equal(M.measurementFor('signup'), undefined, String(choice)); }
  });
  await test('an answer under the old key (v1) never counts: yes or no gives null and no block; v2 works; saving removes v1', () => {
    const OLD = 'hoy.measurement.ads.v1';
    assert.equal(M.CHOICE_KEY, 'hoy.measurement.ads.v2');
    for (const old of ['yes', 'no']) {
      set({ cookie: `_fbp=${FBP}` });
      localStorage.setItem(OLD, old);
      assert.equal(M.storedChoice(), null, old);
      assert.equal(M.measurementFor('signup'), undefined, old);
    }
    set({ cookie: `_fbp=${FBP}` });
    const store = new Map([[OLD, 'yes']]);
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
    assert.equal(M.storedChoice(), null);
    M.saveChoice('yes');
    assert.equal(store.get(M.CHOICE_KEY), 'yes');
    assert.equal(store.has(OLD), false);
    assert.equal(M.storedChoice(), 'yes');
    assert.ok(M.measurementFor('signup'));
    // a storage that cannot remove still keeps the new choice
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: () => { throw new Error('blocked'); } };
    assert.doesNotThrow(() => M.saveChoice('no'));
    assert.equal(M.storedChoice(), 'no');
  });
  await test('Allow with neither _fbp nor _fbc: no block', () => {
    set({ choice: 'yes', cookie: 'other=1; _fbpx=zz' });
    assert.equal(M.measurementFor('checkout'), undefined);
  });
  await test('Allow with a cookie: the block, cookie values untouched (case and encoding)', () => {
    set({ choice: 'yes', cookie: `a=b; _fbp=${FBP}; _fbc=${FBC}%7E` });
    assert.deepEqual(M.measurementFor('signup'), { consent: 'granted', fbp: FBP, fbc: `${FBC}%7E`, userAgent: 'Mozilla/5.0 (Test)', pageUrl: 'https://hoy.example/registro' });
  });
  await test('one cookie is enough; the other key is absent, not empty', () => {
    set({ choice: 'yes', cookie: `_fbc=${FBC}` });
    const m = M.measurementFor('signup');
    assert.equal(m.fbc, FBC); assert.equal('fbp' in m, false);
  });
  await test('pageUrl: fixed path per event, only ad parameters kept, never a hash or other query', () => {
    set({ choice: 'yes', cookie: `_fbp=${FBP}`, search: '?utm_source=ig&email=a%40b.co&fbclid=Zz9&x=1' });
    assert.equal(M.measurementFor('signup').pageUrl, 'https://hoy.example/registro?utm_source=ig&fbclid=Zz9');
    assert.equal(M.measurementFor('checkout').pageUrl, 'https://hoy.example/pago?utm_source=ig&fbclid=Zz9');
  });
  await test('read at the moment of the action: a changed choice shows at once', () => {
    set({ choice: 'yes', cookie: `_fbp=${FBP}` });
    assert.ok(M.measurementFor('signup'));
    localStorage.setItem(M.CHOICE_KEY, 'no');
    assert.equal(M.measurementFor('signup'), undefined);
  });
  await test('never throws: a broken environment gives no block', () => {
    set({ choice: 'yes', cookie: `_fbp=${FBP}` });
    Object.defineProperty(globalThis.document, 'cookie', { get() { throw new Error('blocked'); } });
    assert.equal(M.measurementFor('signup'), undefined);
    delete globalThis.window; delete globalThis.document;
    assert.equal(M.measurementFor('signup'), undefined);
  });
  await test('a missing or oversized user agent: none, or cut to 512', () => {
    set({ choice: 'yes', cookie: `_fbp=${FBP}`, ua: '' });
    assert.equal(M.measurementFor('signup'), undefined);
    set({ choice: 'yes', cookie: `_fbp=${FBP}`, ua: 'x'.repeat(900) });
    assert.equal(M.measurementFor('signup').userAgent.length, 512);
  });

  // --- sign-up: only when GET /signup said measurement: true
  await test('GET /signup flag is read, only when it is exactly true', () => {
    assert.equal(cfg({ measurement: true }).measurement, true);
    for (const v of [false, 'true', 1, undefined]) assert.equal('measurement' in cfg({ measurement: v }), false, String(v));
    const ask = M.consentReadFrom(200, { enabled: true, registered: false, consents: [], personFields: ['name'], facetFields: [], measurement: true });
    assert.equal(ask.config.measurement, true);
  });
  await test('an older API (no flag): the sign-up body has no measurement, even for an Allowed visitor', () => {
    set({ choice: 'yes', cookie: `_fbp=${FBP}` });
    assert.equal('measurement' in M.signupBody(form, cfg()), false);
    assert.equal('measurement' in M.enrolmentBody(cfg(), 'Ana Perez', true), false);
    assert.equal('measurement' in M.signupBody(form, cfg({ measurement: false })), false);
  });
  await test('flag true and Allow: both sign-up bodies carry the block; the rest of the body is unchanged', () => {
    set({ choice: 'yes', cookie: `_fbp=${FBP}` });
    const a = M.signupBody(form, cfg({ measurement: true }));
    const b = M.enrolmentBody(cfg({ measurement: true }), 'Ana Perez', true);
    for (const body of [a, b]) assert.equal(body.measurement.fbp, FBP);
    const { measurement, ...rest } = a;
    assert.deepEqual(rest, M.signupBody(form, cfg()));
  });
  await test('flag true but no Allow: no block; a retry re-reads the choice', () => {
    set({ choice: 'no', cookie: `_fbp=${FBP}` });
    assert.equal('measurement' in M.signupBody(form, cfg({ measurement: true })), false);
    localStorage.setItem(M.CHOICE_KEY, 'yes');
    assert.ok(M.signupBody(form, cfg({ measurement: true })).measurement);
  });

  // --- checkout
  await test('checkout: the block is added when allowed, absent otherwise; the booking fields stay as they were', async () => {
    const sent = [];
    const cos = { request: async (m, p, body) => { sent.push(body); return { reference: 'hoy_AbC123xyz', url: 'https://checkout.wompi.co/p/', amount: 1, currency: 'COP', expiresAt: '' }; } };
    set({ choice: 'yes', cookie: `_fbp=${FBP}` });
    await M.startCheckout(cos, { product: 'p1', bookingId: 'b1' });
    assert.deepEqual({ ...sent[0], measurement: undefined }, { product: 'p1', for_entity: 'booking', for_id: 'b1', measurement: undefined });
    assert.equal(sent[0].measurement.pageUrl, 'https://hoy.example/pago');
    set({ choice: 'no', cookie: `_fbp=${FBP}` });
    await M.startCheckout(cos, { product: 'p1' });
    assert.deepEqual(sent[1], { product: 'p1' });
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}

let failed = 0;
for (const [mark, name, err] of results) { console.log(`${mark} ${name}`); if (mark === 'FAIL') { failed++; console.log(err); } }
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
