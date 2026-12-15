// Online payment, website half: the pure parts (checkout calls, refusal copy, the session "off" memory, the reference kept
// across the redirect, the return page's state mapping, the online hold display) and the copy (ES and EN for every key).
// Bundles the TypeScript with esbuild, no browser. Run: node scripts/test-online-payments.mjs
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'hoy-online-'));
const results = [];
async function test(name, fn) { try { await fn(); results.push(['ok  ', name]); } catch (e) { results.push(['FAIL', name, e]); } }

try {
  const file = join(dir, 'online.mjs');
  await build({
    stdin: { contents: `export * from './src/modules/customer/booking/onlinePayment';
export { holdView, holdMethodOf, holdMinutesFor, serverPaymentStatus } from './src/modules/customer/booking/serverBooking';
export { BOOKING_POLICY_DEFAULTS } from './src/modules/customer/booking/bookingPolicy';
export { bookingStrings } from './src/modules/customer/booking/strings';
export { parseAppConfig } from './src/auth/appConfig';
export { payHold } from './src/modules/transfers/launch/TransferPayPage';`, resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'esm', outfile: file, logLevel: 'silent', jsx: 'automatic',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl', '.jpg': 'dataurl' },
  });
  const O = await import(pathToFileURL(file));

  const product = (kind, extra = {}) => ({ id: `p_${kind}`, data: { key: kind, name: kind, kind, price: 38000, active: true, ...extra } });
  const calls = [];
  const cosWith = (answers) => ({ request: async (method, path, body, opts) => { calls.push({ method, path, body, opts }); const a = answers(method, path, body); if (a instanceof Error) throw a; return a; } });
  const refused = (code, status = 422) => Object.assign(new Error(code), { code, status });

  // --- which products are offered online
  await test('online is offered for single, pack and trial only; never gift, group, private or an affiliate-only product', () => {
    for (const k of ['single', 'pack', 'trial']) assert.equal(O.onlineOffered(product(k)), true, k);
    for (const k of ['gift', 'group', 'private']) assert.equal(O.onlineOffered(product(k)), false, k);
    assert.equal(O.onlineOffered(product('pack', { audience: 'affiliate' })), false);
    assert.equal(O.onlineOffered(product('pack', { audience: 'public,affiliate' })), false);
    assert.equal(O.onlineOffered(null), false);
  });

  // --- starting a checkout
  await test('a single class posts the product and its own booking; a pack or trial posts the product only', async () => {
    calls.length = 0;
    const ok = { reference: 'hoy_AbC123xyz', url: 'https://checkout.wompi.co/p/?x=1', amount: 38000, currency: 'COP', expiresAt: '2026-12-10T10:15:00Z' };
    const cos = cosWith(() => ok);
    const c = await O.startCheckout(cos, { product: 'p1', bookingId: 'b1' });
    assert.deepEqual(calls[0], { method: 'POST', path: '/payments/online/checkouts', body: { product: 'p1', for_entity: 'booking', for_id: 'b1' }, opts: undefined });
    assert.equal(c.reference, 'hoy_AbC123xyz');
    await O.startCheckout(cos, { product: 'p2' });
    assert.deepEqual(calls[1].body, { product: 'p2' });
    assert.equal(calls[1].opts, undefined, 'no idempotency key is sent (a retry is a new checkout)');
  });

  await test('the gateway link must be https without credentials; anything else is refused, never navigated to', async () => {
    for (const bad of ['http://checkout.wompi.co/p/', 'javascript:alert(1)', 'https://user:pw@evil.example/', '//evil.example', '', null, 5]) {
      assert.equal(O.safeCheckoutUrl(bad), null, String(bad));
      await assert.rejects(O.startCheckout(cosWith(() => ({ reference: 'hoy_AbC123xyz', url: bad })), { product: 'p' }), (e) => e.code === 'checkout_unavailable');
    }
    assert.ok(O.safeCheckoutUrl('https://checkout.wompi.co/p/?public-key=pub_test_x'));
    await assert.rejects(O.startCheckout(cosWith(() => ({ reference: 'a/../b', url: 'https://checkout.wompi.co/p/' })), { product: 'p' }));
  });

  await test('the status answer names the booking as `for`; the gateway’s query is read from the search and from the hash', async () => {
    const cos = cosWith(() => ({ reference: 'x', state: 'confirmed', payment: 'pay1', for: { entity: 'booking', id: 'b7', status: 'booked' } }));
    const st = await O.checkoutStatus(cos, 'hoy_AbC123xyz');
    assert.deepEqual(st.booking, { id: 'b7', status: 'booked' });
    assert.equal(st.payment, 'pay1');
    assert.equal(O.referenceFromLocation('?ref=hoy_AbC123xyz&id=1-2', '#/app/pay/return'), 'hoy_AbC123xyz');
    assert.equal(O.referenceFromLocation('', '#/app/pay/return?ref=hoy_InHash999&id=1-2'), 'hoy_InHash999');
    assert.equal(O.referenceFromLocation('?ref=%3Cx%3E', '#/app/pay/return'), null);
    assert.equal(O.referenceFromLocation('', '#/app/pay/return'), null);
  });

  await test('the status call follows the reference only; an unknown state word is "waiting", never a success', async () => {
    calls.length = 0;
    const cos = cosWith(() => ({ reference: 'x', state: 'APPROVED', booking: { id: 'b', status: 'booked' } }));
    const st = await O.checkoutStatus(cos, 'hoy_AbC123xyz?id=1-2');
    assert.equal(calls[0].path, '/payments/online/checkouts/hoy_AbC123xyz');
    assert.equal(calls[0].method, 'GET');
    assert.equal(st.state, 'waiting');
    await assert.rejects(O.checkoutStatus(cos, '../../me'), (e) => e.status === 404);
  });

  // --- refusals → Spanish copy
  const es = (key) => O.bookingStrings[key]?.es;
  const en = (key) => O.bookingStrings[key]?.en;
  await test('every online refusal code has ES and EN copy, and a raw error never reaches the screen', () => {
    for (const code of O.ONLINE_REFUSALS) {
      const m = O.onlineErrorCopy(refused(code));
      assert.equal(m.key, `customer.online.refusal.${code}`);
      assert.ok(es(m.key) && en(m.key), code);
    }
    // a booking refusal at the hold step keeps its own copy
    assert.equal(O.onlineErrorCopy(refused('occurrence_full')).key, 'customer.refusal.occurrence_full');
    // a lost answer: try again; unknown: generic with the code, never the message
    assert.equal(O.onlineErrorCopy(refused('network_error', 0)).key, 'customer.online.refusal.network');
    assert.equal(O.onlineErrorCopy(refused('checkout_unavailable', 502)).key, 'customer.online.refusal.network');
    const g = O.onlineErrorCopy(refused('some_new_code'));
    assert.deepEqual(g, { key: 'customer.online.refusal.generic', vars: { code: 'some_new_code' } });
    assert.match(es(g.key), /\{code\}/);
    assert.equal(O.onlineErrorCopy(new Error('boom: stack trace')).key, 'customer.online.refusal.generic');
  });

  await test('online_payment_off hides the button for the session (memory and sessionStorage); other refusals do not', () => {
    const store = new Map();
    const fake = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
    O.resetOnlineOff(fake);
    assert.equal(O.onlineKnownOff(), false);
    assert.equal(O.isOnlineOff(refused('hold_expired')), false);
    assert.equal(O.isOnlineOff(refused('online_payment_off', 404)), true);
    O.markOnlineOff(fake);
    assert.equal(O.onlineKnownOff(), true);
    assert.equal(store.get(O.OFF_KEY), '1');
    O.resetOnlineOff(fake);
    assert.equal(O.onlineKnownOff(), false);
  });

  await test('a hold made for a checkout that cannot start is released; a lost answer keeps it (the booking page can retry)', () => {
    for (const c of ['online_payment_off', 'trial_used', 'product_inactive', 'audience_not_allowed', 'product_not_online', 'person_required', 'not_an_online_hold', 'product_not_for_booking', 'invalid_amount', 'forbidden', 'validation', 'some_new_4xx_code']) assert.equal(O.releasesHold(refused(c)), true, c);
    for (const c of ['hold_expired', 'network_error', 'checkout_unavailable', 'service_unavailable']) assert.equal(O.releasesHold(refused(c, c === 'checkout_unavailable' ? 502 : 0)), false, c);
    assert.equal(O.releasesHold(refused('upstream_failed', 503)), false, '5xx keeps the hold');
    assert.equal(O.releasesHold(Object.assign(refused('x'), { ambiguous: true })), false, 'ambiguous keeps the hold');
    for (const c of ['not_an_online_hold', 'product_not_for_booking', 'invalid_amount', 'forbidden', 'validation']) assert.ok(es(O.onlineErrorCopy(refused(c)).key) && en(O.onlineErrorCopy(refused(c)).key), c);
  });

  // --- the reference across the redirect
  await test('the reference is kept before leaving and read back; the link wins, the gateway’s ?id is ignored', () => {
    const store = new Map();
    const fake = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
    assert.equal(O.returnReference(null, fake), null);
    O.rememberCheckout({ reference: 'hoy_Kept123456', bookingId: 'b9' }, 1000, fake);
    assert.deepEqual(O.recalledCheckout(fake), { reference: 'hoy_Kept123456', bookingId: 'b9', at: 1000 });
    assert.equal(O.returnReference(null, fake), 'hoy_Kept123456');
    assert.equal(O.returnReference('hoy_FromLink99?id=1234-56', fake), 'hoy_FromLink99');
    assert.equal(O.returnReference('<script>', fake), 'hoy_Kept123456', 'junk in the link falls back to the kept reference');
    O.forgetCheckout(fake);
    assert.equal(O.returnReference('..', fake), null);
    store.set(O.PENDING_KEY, '{not json');
    assert.equal(O.recalledCheckout(fake), null);
  });

  // --- the return page's state mapping
  await test('return page: confirmed / waiting / failed / attention, each from the server state', () => {
    const v = (state, ms = 0) => O.returnView({ state }, ms);
    assert.equal(v('confirmed'), 'confirmed');
    assert.equal(v('attention'), 'attention');
    assert.equal(v('failed'), 'failed');
    assert.equal(v('expired'), 'expired');
    assert.equal(v('open'), 'waiting');
    assert.equal(v('waiting'), 'waiting');
  });

  await test('return page: still waiting after about 2 minutes says "still confirming"; a settled state is never replaced by the timeout', () => {
    assert.equal(O.POLL_MS, 3000);
    assert.equal(O.GIVE_UP_MS, 120000);
    assert.equal(O.returnView({ state: 'open' }, O.GIVE_UP_MS - 1), 'waiting');
    assert.equal(O.returnView({ state: 'open' }, O.GIVE_UP_MS), 'still_confirming');
    assert.equal(O.returnView({ state: 'waiting' }, O.GIVE_UP_MS + 5000), 'still_confirming');
    assert.equal(O.returnView({ state: 'confirmed' }, O.GIVE_UP_MS * 2), 'confirmed');
    assert.equal(O.returnView({ state: 'attention' }, O.GIVE_UP_MS * 2), 'attention');
    assert.equal(O.keepPolling('waiting'), true);
    for (const view of ['confirmed', 'failed', 'expired', 'attention', 'still_confirming', 'not_found']) assert.equal(O.keepPolling(view), false, view);
  });

  await test('return page: no answer yet keeps waiting; not found (another person’s or unknown) stops at once; a blip does not', () => {
    assert.equal(O.returnView(null, 0), 'waiting');
    assert.equal(O.returnView(null, 5000, refused('network_error', 0)), 'waiting');
    assert.equal(O.returnView(null, 5000, refused('service_unavailable', 503)), 'waiting');
    assert.equal(O.returnView(null, 5000, refused('not_found', 404)), 'not_found');
    assert.equal(O.returnView(null, O.GIVE_UP_MS, refused('network_error', 0)), 'still_confirming');
    // after a read succeeded, a later blip keeps the last known state
    assert.equal(O.returnView({ state: 'open' }, 6000, refused('network_error', 0)), 'waiting');
  });

  await test('return page: a refusal that will not change (403, 401) stops with "still confirming"; no session is not an endless spinner', () => {
    assert.equal(O.returnView(null, 3000, refused('forbidden', 403)), 'still_confirming');
    assert.equal(O.returnView(null, 3000, refused('unauthorized', 401)), 'still_confirming');
    assert.equal(O.returnView(null, 3000, refused('not_found', 404)), 'not_found');
    // no connection object at all: waits, then gives up like any other silence
    assert.equal(O.returnView(null, 3000, Object.assign(new Error('disconnected'), { code: 'disconnected' })), 'waiting');
    assert.equal(O.returnView(null, O.GIVE_UP_MS, Object.assign(new Error('disconnected'), { code: 'disconnected' })), 'still_confirming');
  });

  await test('the return page copy exists in ES and EN for every state', () => {
    for (const k of ['waiting', 'still', 'confirmed', 'failed', 'expired', 'attention', 'notFound']) for (const part of ['title', 'body']) {
      const key = `customer.online.return.${k}.${part}`;
      assert.ok(es(key) && en(key), key);
    }
    assert.match(es('customer.online.return.still.body'), /correo/);
    assert.match(es('customer.online.return.attention.body'), /estudio/);
  });

  // --- online holds read as online
  const holdRow = (extra = {}) => ({ status: 'held', payment_method: 'online', hold_until: new Date(Date.now() + 14 * 60_000).toISOString(), ...extra });
  const policy = O.BOOKING_POLICY_DEFAULTS;
  const classStart = new Date(Date.now() + 5 * 3600_000).toISOString();
  await test('an online hold reads as online (not as a transfer), with the 15-minute hold and the countdown from hold_until', () => {
    const view = O.holdView(holdRow(), classStart, policy);
    assert.equal(view.method, 'online');
    assert.equal(view.phase, 'running');
    assert.equal(view.minutes, 15);
    assert.ok(Math.abs(Date.parse(view.until) - (Date.now() + 14 * 60_000)) < 5000, 'the countdown ends at hold_until');
    assert.equal(O.holdView(holdRow({ policy_hold_minutes: 20 }), classStart, policy).minutes, 20, 'the booking’s own copy of the hold wins');
    assert.equal(O.holdView(holdRow({ hold_until: new Date(Date.now() - 1000).toISOString() }), classStart, policy).phase, 'expired');
    assert.equal(O.serverPaymentStatus(holdRow()), 'pending');
  });

  await test('transfer and desk holds read exactly as before; an unknown or empty method is a transfer', () => {
    assert.equal(O.holdView(holdRow({ payment_method: 'desk' }), classStart, policy).method, 'desk');
    assert.equal(O.holdView(holdRow({ payment_method: 'desk' }), classStart, policy).minutes, 60);
    assert.equal(O.holdView(holdRow({ payment_method: 'transfer' }), classStart, policy).method, 'transfer');
    assert.equal(O.holdView(holdRow({ payment_method: null }), classStart, policy).method, 'transfer');
    assert.equal(O.holdView(holdRow({ payment_method: 'bitcoin' }), classStart, policy).method, 'transfer');
    assert.equal(O.holdMethodOf('online'), 'online');
    assert.equal(O.holdMinutesFor('transfer', policy), 15);
  });

  await test('the payment page reads an online hold as online too (it used to turn every non-desk method into a transfer)', () => {
    const booking = { id: 'b1', data: { status: 'held', payment_method: 'online', hold_until: holdRow().hold_until } };
    assert.equal(O.payHold(booking, classStart, policy).method, 'online');
    assert.equal(O.payHold({ ...booking, data: { ...booking.data, payment_method: 'desk' } }, classStart, policy).method, 'desk');
    assert.equal(O.payHold({ ...booking, data: { ...booking.data, payment_method: 'transfer' } }, classStart, policy).method, 'transfer');
  });

  await test('every hold phase and the checkout choices have online copy in ES and EN', () => {
    for (const k of ['customer.srv.hold.running.online', 'customer.srv.hold.not_started.online', 'customer.srv.hold.until_class.online', 'customer.srv.hold.pending.online',
      'customer.srv.hold.explain.online', 'customer.srv.method.online', 'customer.srv.cta.online', 'customer.online.cta', 'customer.online.how', 'customer.online.pay.holdNote']) assert.ok(es(k) && en(k), k);
    assert.match(es('customer.srv.hold.running.online'), /en línea/);
  });
  // --- the deployment's switch
  const cfg = { tenant: 'hoy', apiBase: '/api/cos', clerkPublishableKey: 'pk_test_ZXhhbXBsZS5jbGVyay5hY2NvdW50cy5kZXYk', environment: 'test' };
  await test('app config: onlinePayments is read only when it is exactly true; absent or anything else leaves it out', () => {
    assert.equal('onlinePayments' in O.parseAppConfig(cfg), false);
    for (const v of [false, 'true', 1, null, 'yes']) assert.equal('onlinePayments' in O.parseAppConfig({ ...cfg, onlinePayments: v }), false, String(v));
    assert.equal(O.parseAppConfig({ ...cfg, onlinePayments: true }).onlinePayments, true);
  });
  await test('app config: publicBookingClosedFrom is read only as a real date or "off"; anything else leaves it out', () => {
    assert.equal('publicBookingClosedFrom' in O.parseAppConfig(cfg), false);
    for (const v of [true, 1, null, '', 'OFF', '2026-02-30', '2026-13-01', 'soon']) assert.equal('publicBookingClosedFrom' in O.parseAppConfig({ ...cfg, publicBookingClosedFrom: v }), false, String(v));
    assert.equal(O.parseAppConfig({ ...cfg, publicBookingClosedFrom: 'off' }).publicBookingClosedFrom, 'off');
    assert.equal(O.parseAppConfig({ ...cfg, publicBookingClosedFrom: '2026-12-20' }).publicBookingClosedFrom, '2026-12-20');
  });
  await test('the switch is off by default (no config, failed read), and on only when the server says so', async () => {
    assert.equal(await O.onlinePaymentsEnabled(), false, 'no document, no config: off');
    globalThis.document = { baseURI: 'http://hoy.test/' };
    const answer = (body) => async () => ({ ok: true, json: async () => body });
    globalThis.fetch = answer({ ...cfg });
    assert.equal(await O.onlinePaymentsEnabled(), false, 'config without the key: off');
    // a config already read is cached by the app; a fresh module instance would read the new answer
    const f2 = join(dir, 'online2.mjs');
    await build({ stdin: { contents: "export * from './src/modules/customer/booking/onlinePayment';", resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', outfile: f2, logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' } });
    globalThis.fetch = answer({ ...cfg, onlinePayments: true });
    const P = await import(pathToFileURL(f2));
    assert.equal(await P.onlinePaymentsEnabled(), true);
    delete globalThis.document;
  });

  // The hook and the page are React; their rules are pinned in the source (no browser here).
  const { readFile } = await import('node:fs/promises');
  const hook = await readFile('src/modules/customer/booking/useOnlineCheckout.ts', 'utf8');
  const page = await readFile('src/modules/customer/pages/PayReturnPage.tsx', 'utf8');
  await test('the checkout hook resumes the hold it made (never books twice) and resets on pageshow persisted', () => {
    assert.match(hook, /input\.bookingId \?\? created\.current/);
    assert.match(hook, /await onlinePaymentsEnabled\(\)\)\) throw new CosError\('online_payment_off'/);
    assert.ok(hook.indexOf('onlinePaymentsEnabled()') < hook.indexOf('input.makeBooking()'), 'the switch is checked before any booking is made');
    assert.match(hook, /created\.current = bookingId/);
    assert.match(hook, /'pageshow'/);
    assert.match(hook, /e\.persisted/);
  });
  await test('the return page uses the kept booking only for the kept reference, reads the clean link reference first, and runs without a connection', () => {
    assert.match(page, /kept\.reference === reference/);
    assert.match(page, /cleanReference\(params\.get\('ref'\)\) \?\? referenceFromLocation/);
    assert.doesNotMatch(page, /if \(!cos \|\| !reference\) return/);
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}

let failed = 0;
for (const [mark, name, err] of results) { console.log(`${mark} ${name}`); if (err) { failed++; console.log(`     ${String(err.stack ?? err).split('\n').slice(0, 4).join('\n     ')}`); } }
console.log(failed ? `\n${failed} of ${results.length} failed` : `\nAll ${results.length} online payment checks passed`);
process.exit(failed ? 1 : 0);
