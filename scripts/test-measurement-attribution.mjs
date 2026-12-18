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
export * from './src/auth/companyOsIdentity';
export { clearLocalTraces, clearAdAllow } from './src/auth/localTraces';
export { trackPage, pixelLoaded } from './src/measurement/pixel';
export { startCheckout } from './src/modules/customer/booking/onlinePayment';`, resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'esm', outfile: file, logLevel: 'silent', jsx: 'automatic',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl', '.jpg': 'dataurl' },
  });
  const M = await import(pathToFileURL(file));

  const FBP = 'fb.1.1700000000000.123456789';
  const FBC = 'fb.1.1700000000000.IwAR3xYz_AbC-123.def';   // the shape the API accepts; case matters
  const set = ({ choice, cookie = '', search = '', ua = 'Mozilla/5.0 (Test)' } = {}) => {
    M.forgetMemoryChoice?.();
    const store = new Map(choice ? [[M.CHOICE_KEY, choice]] : []);
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k), get length() { return store.size; }, key: (i) => [...store.keys()][i] ?? null };
    globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {}, length: 0, key: () => null };
    globalThis.document = { cookie };
    globalThis.window = { location: { origin: 'https://hoy.example', hostname: 'hoy.example', search } };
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
  // --- review fixes
  await test('400 with the block, then success: one more post without it, the second answer is used', async () => {
    const sent = [];
    const answers = [{ status: 400, body: {} }, { status: 200, body: { ok: 1 } }];
    const send = async (b) => { sent.push(b); return answers.shift(); };
    const out = await M.postSignupWithFallback(send, { person: { a: 1 }, measurement: { consent: 'granted' } });
    assert.equal(sent.length, 2); assert.ok('measurement' in sent[0]); assert.equal('measurement' in sent[1], false);
    assert.deepEqual(sent[1], { person: { a: 1 } }); assert.equal(out.status, 200);
  });
  await test('400 twice: the second answer, two posts only', async () => {
    let n = 0; const send = async () => ({ status: 400, body: { n: ++n } });
    const out = await M.postSignupWithFallback(send, { x: 1, measurement: {} });
    assert.equal(n, 2); assert.equal(out.body.n, 2);
  });
  await test('400 without the block: one post; 409, 500, 200 with the block: one post', async () => {
    for (const [status, body] of [[400, { x: 1 }], [409, { x: 1, measurement: {} }], [500, { x: 1, measurement: {} }], [200, { x: 1, measurement: {} }]]) {
      let n = 0; const send = async () => { n++; return { status, body: {} }; };
      const out = await M.postSignupWithFallback(send, body);
      assert.equal(n, 1, String(status)); assert.equal(out.status, status);
    }
  });
  await test('sign-up callers use the fallback', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const f of ['src/modules/identity/pages.tsx', 'src/auth/CustomerEnrolment.tsx']) assert.match(await readFile(f, 'utf8'), /postSignupWithFallback\(/, f);
  });

  const cookieLog = () => { const writes = []; Object.defineProperty(globalThis.document, 'cookie', { get: () => '', set: (v) => writes.push(v), configurable: true }); return writes; };
  await test('real sign-out: a stored Allow and the Meta cookies are cleared, the next person is asked', () => {
    set({ choice: 'yes', cookie: `_fbp=${FBP}` });
    const writes = cookieLog();
    M.clearLocalTraces();
    assert.equal(M.storedChoice(), null);
    for (const name of ['_fbp', '_fbc']) assert.ok(writes.some((w) => w.startsWith(`${name}=;`) && w.includes('Max-Age=0')), name);
  });
  await test('real sign-out: a stored Decline stays', () => {
    set({ choice: 'no' });
    cookieLog();
    M.clearLocalTraces();
    assert.equal(M.storedChoice(), 'no');
  });
  await test('real sign-out: an in-memory Allow (storage blocked) is cleared too', () => {
    set({});
    globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); }, length: 0, key: () => null };
    M.saveChoice('yes');
    assert.equal(M.storedChoice(), 'yes');
    cookieLog();
    M.clearLocalTraces();
    assert.equal(M.storedChoice(), null);
  });
  await test('the stuck-reload (keepConsentDeferral) is not a sign-out: Allow and cookies stay', () => {
    set({ choice: 'yes', cookie: `_fbp=${FBP}` });
    const writes = cookieLog();
    M.clearLocalTraces({ keepConsentDeferral: true });
    assert.equal(M.storedChoice(), 'yes'); assert.equal(writes.length, 0);
  });
  await test('sign-out never throws, even with storage and cookies blocked', () => {
    set({ choice: 'yes' });
    globalThis.localStorage = { getItem() { throw new Error('b'); }, setItem() { throw new Error('b'); }, removeItem() { throw new Error('b'); }, get length() { throw new Error('b'); }, key() { throw new Error('b'); } };
    Object.defineProperty(globalThis.document, 'cookie', { set() { throw new Error('b'); }, get() { throw new Error('b'); }, configurable: true });
    assert.doesNotThrow(() => M.clearLocalTraces());
  });

  await test('a Decline whose write failed: the stored Allow is removed, and No wins', () => {
    set({ choice: 'yes' });
    const store = new Map([[M.CHOICE_KEY, 'yes']]);
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem() { throw new Error('quota'); }, removeItem: (k) => store.delete(k) };
    M.saveChoice('no');
    assert.equal(store.has(M.CHOICE_KEY), false);
    assert.equal(M.storedChoice(), 'no');
  });
  await test('a Decline whose write and removal both failed: the in-memory No wins over the stored Allow', () => {
    set({ choice: 'yes' });
    globalThis.localStorage = { getItem: () => 'yes', setItem() { throw new Error('quota'); }, removeItem() { throw new Error('b'); } };
    M.saveChoice('no');
    assert.equal(M.storedChoice(), 'no');
  });
  await test('an Allow made in another tab takes effect (storage event), after a lost No', () => {
    set({ choice: 'yes' });
    let value = 'yes';
    globalThis.localStorage = { getItem: () => value, setItem() { throw new Error('quota'); }, removeItem() { throw new Error('b'); } };
    M.saveChoice('no');
    assert.equal(M.storedChoice(), 'no');
    value = 'yes'; M.forgetMemoryChoice();
    assert.equal(M.storedChoice(), 'yes');
  });
  await test('a Decline that was written does not hold back a later Allow from another tab', () => {
    set({});
    M.saveChoice('no');
    localStorage.setItem(M.CHOICE_KEY, 'yes');
    assert.equal(M.storedChoice(), 'yes');
  });

  // --- audit fixes: wiring the unit tests cannot reach (no browser here), checked in the source, and the Pixel revoke
  const { readFile } = await import('node:fs/promises');
  await test('real sign-out revokes Meta consent only when the Pixel is loaded (before it loads: no call)', async () => {
    const calls = [];
    set({ choice: 'yes', cookie: `_fbp=${FBP}` });
    cookieLog();
    globalThis.window.fbq = (...a) => calls.push(a.join(','));
    assert.equal(M.pixelLoaded(), false);
    M.clearLocalTraces();
    assert.deepEqual(calls, [], 'not loaded');
    // load the Pixel in this fake document, then replace its fbq with a spy
    set({ choice: 'yes', cookie: `_fbp=${FBP}` });
    globalThis.document.createElement = () => ({}); globalThis.document.head = { append() {} };
    globalThis.window.location.href = 'https://hoy.example/';
    M.trackPage('1234567890123', '/', false, () => true);
    assert.equal(M.pixelLoaded(), true);
    globalThis.window.fbq = (...a) => calls.push(a.join(','));
    cookieLog();
    M.clearLocalTraces();
    assert.deepEqual(calls, ['consent,revoke']);
  });
  await test('the storage listener drops the in-memory choice (forgetMemoryChoice)', async () => {
    const src = await readFile('src/measurement/AdMeasurement.tsx', 'utf8');
    assert.match(src, /addEventListener\('storage'[\s\S]{0,400}forgetMemoryChoice\(\)|changed = [\s\S]{0,200}forgetMemoryChoice\(\)/);
  });
  await test('the Pixel effect re-reads the stored choice first and only sets state to it (no loop)', async () => {
    const src = await readFile('src/measurement/AdMeasurement.tsx', 'utf8');
    assert.match(src, /useEffect\(\(\) => \{(?:\s*\/\/[^\n]*)*\s*const current = stored\(\);\s*if \(current !== choice\) \{ setChoice\(current\); return; \}\s*if \(!id\) return;/);
  });
  await test('a session that ends clears the Allow in a layout effect, before the website effects run', async () => {
    const src = await readFile('src/auth/ProductionSession.tsx', 'utf8');
    assert.match(src, /useLayoutEffect\(\(\) => \{\s*if \(!isLoaded\) return;\s*if \(wasSignedIn\.current && !isSignedIn\) clearLocalTraces\(\);/);
  });
  await test('our sign-out clears the Allow and the cookies before waiting for Clerk', async () => {
    const src = await readFile('src/auth/ProductionSession.tsx', 'utf8');
    const at = src.indexOf('await clerk.signOut()');
    const before = src.slice(0, at);
    assert.ok(at > 0 && before.lastIndexOf('clearAdAllow()') > before.lastIndexOf('const signOut = useCallback'), 'clearAdAllow() before the await');
    assert.match(src, /clearAdAllow[^;]*from '\.\/localTraces'/);
    assert.match(src.slice(at), /^await clerk\.signOut\(\); \} finally \{ clearLocalTraces\(\)/);
  });
  await test('clearAdAllow is exported, and never throws with everything blocked', () => {
    assert.equal(typeof M.clearAdAllow, 'function');
    set({ choice: 'yes' });
    globalThis.localStorage = { getItem() { throw new Error('b'); }, removeItem() { throw new Error('b'); } };
    Object.defineProperty(globalThis.document, 'cookie', { set() { throw new Error('b'); }, get() { throw new Error('b'); }, configurable: true });
    assert.doesNotThrow(() => M.clearAdAllow());
  });

  await test('Allow with neither _fbp nor _fbc: no block', () => {
    set({ choice: 'yes', cookie: 'other=1; _fbpx=zz' });
    assert.equal(M.measurementFor('checkout'), undefined);
  });
  await test('Allow with a cookie: the block, cookie values untouched (case and encoding)', () => {
    set({ choice: 'yes', cookie: `a=b; _fbp=${FBP}; _fbc=${FBC}` });
    assert.deepEqual(M.measurementFor('signup'), { consent: 'granted', fbp: FBP, fbc: FBC, userAgent: 'Mozilla/5.0 (Test)', pageUrl: 'https://hoy.example/registro' });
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
