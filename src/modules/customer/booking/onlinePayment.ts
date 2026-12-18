import { useSyncExternalStore } from 'react';
import { loadAppConfig } from '../../../auth/appConfig';
import { CosError, errorCode, type CosPort } from '../../transfers/launch/cos';
import { BOOKING_REFUSALS, refusalCode } from './refusals';
import { withMeasurement } from '../../../measurement/attribution';
import { isAffiliateOnly, rowOnDay, type ProductRow } from '../../products/launch/productMaster';

/**
 * Online payment (Wompi through Company OS). The browser never talks to the gateway and never decides a payment: it asks
 * Company OS for a checkout, sends the customer to the gateway's page, and on return shows what Company OS says
 * (`GET /payments/online/checkouts/:reference`). The gateway's notification reaches Company OS through this site's server
 * (`POST /webhooks/payments/wompi`, server/app.mjs).
 */

/** Only single classes, packs and the trial are paid online. Gift, group, affiliate-only and private products are not. */
export const ONLINE_KINDS: readonly string[] = ['single', 'pack', 'trial'];
export const onlineOffered = (product: Pick<ProductRow, 'data'> | null | undefined): boolean =>
  !!product && ONLINE_KINDS.includes(product.data.kind) && !isAffiliateOnly(product);

/** What Company OS answers to a new checkout. */
export interface Checkout { reference: string; url: string; amount: number; currency: string; expiresAt: string }
export type CheckoutState = 'open' | 'waiting' | 'confirmed' | 'failed' | 'expired' | 'attention';
export interface CheckoutStatus { reference: string; state: CheckoutState; booking?: { id: string; status: string } | null; payment?: string | null }
/** Company OS names the booking `for: { entity: "booking", id, status }`; the page reads it as `booking`. */

const CHECKOUTS = '/payments/online/checkouts';
const REFERENCE = /^[A-Za-z0-9_-]{6,128}$/;

/** The reference as a path part, or null when it is not one (it comes from a link). */
export function cleanReference(raw: string | null | undefined): string | null {
  // The gateway may append its own `?id=…` to our return address: only the leading reference characters count.
  const m = /^[A-Za-z0-9_-]+/.exec(String(raw ?? '').trim());
  return m && REFERENCE.test(m[0]) ? m[0] : null;
}

/** The gateway's page: https only, no credentials. Anything else is never navigated to. */
export function safeCheckoutUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : null;
  } catch { return null; }
}

/** The product row (record id) on sale today for a key: the checkout names the product by its record id. */
export async function productRecord(cos: CosPort, key: string, today: string): Promise<ProductRow | null> {
  const rows: ProductRow[] = [];
  for (let offset = 0; ; offset += 500) {
    const page = await cos.request<{ data: ProductRow[] }>('POST', '/query', { entity: 'product', filter: { field: 'key', op: 'eq', value: key }, limit: 500, offset });
    rows.push(...page.data);
    if (page.data.length < 500) break;
  }
  return rowOnDay(rows, key, today);
}

/**
 * Asks Company OS for the gateway link. A single class names its own held online booking; a pack or the trial names only
 * the product. No idempotency key: a retry may make a second checkout, which Company OS prices again and only one can be paid
 * for a held booking.
 */
export async function startCheckout(cos: CosPort, input: { product: string; bookingId?: string | null }): Promise<Checkout> {
  const body: Record<string, unknown> = { product: input.product };
  if (input.bookingId) { body.for_entity = 'booking'; body.for_id = input.bookingId; }
  // Only for a visitor who pressed Allow, read now (an older API ignores the key). Never a reason to fail the payment.
  const answer = await cos.request<Partial<Checkout>>('POST', CHECKOUTS, withMeasurement(body, 'checkout'));
  const url = safeCheckoutUrl(answer?.url);
  const reference = cleanReference(answer?.reference);
  if (!url || !reference) throw new CosError('checkout_unavailable', 502);
  return { reference, url, amount: Number(answer.amount ?? 0), currency: String(answer.currency ?? 'COP'), expiresAt: String(answer.expiresAt ?? '') };
}

export async function checkoutStatus(cos: CosPort, reference: string): Promise<CheckoutStatus> {
  const ref = cleanReference(reference);
  if (!ref) throw new CosError('not_found', 404);
  const a = await cos.request<Partial<CheckoutStatus>>('GET', `${CHECKOUTS}/${encodeURIComponent(ref)}`);
  const known: readonly string[] = ['open', 'waiting', 'confirmed', 'failed', 'expired', 'attention'];
  // An unknown word is "still waiting", never a success.
  const state = known.includes(a?.state ?? '') ? (a.state as CheckoutState) : 'waiting';
  const raw = a as { for?: { entity?: string; id?: string; status?: string } | null; booking?: { id: string; status: string } | null } | undefined;
  const target = raw?.for && raw.for.entity === 'booking' && typeof raw.for.id === 'string' ? { id: raw.for.id, status: String(raw.for.status ?? '') } : raw?.booking ?? null;
  return { reference: ref, state, booking: target, payment: a?.payment ?? null };
}

// ---------------------------------------------------------------------------------------------
// Refusals → Spanish copy (customer.online.refusal.*); anything else is the generic message
// ---------------------------------------------------------------------------------------------

export const ONLINE_REFUSALS = [
  'online_payment_off', 'hold_expired', 'not_an_online_hold', 'product_not_for_booking', 'invalid_amount', 'forbidden', 'validation', 'trial_used', 'product_inactive', 'audience_not_allowed', 'product_not_online', 'person_required',
] as const;

/**
 * The copy for any error while starting a checkout, from either step: the online refusals first, a lost answer as "try again",
 * then the booking refusals (`customer.refusal.*`: a full class, an overlap), else the generic message with the code.
 */
export function onlineErrorCopy(error: unknown): { key: string; vars: { code: string } } {
  const code = errorCode(error);
  const vars = { code };
  if ((ONLINE_REFUSALS as readonly string[]).includes(code)) return { key: `customer.online.refusal.${code}`, vars };
  if (code === 'not_found' || code === 'for_record_not_found') return { key: 'customer.online.refusal.not_found', vars };
  if (['network_error', 'service_unavailable', 'upstream_timeout', 'upstream_unavailable', 'checkout_unavailable'].includes(code) || (error as { ambiguous?: unknown } | null)?.ambiguous === true) return { key: 'customer.online.refusal.network', vars };
  if ((BOOKING_REFUSALS as readonly string[]).includes(code)) return { key: `customer.refusal.${code}`, vars };
  return { key: 'customer.online.refusal.generic', vars };
}

/** The refusals after which online payment is not possible at all here: the button is hidden for the session. */
export const isOnlineOff = (error: unknown): boolean => errorCode(error) === 'online_payment_off';
/**
 * After a firm refusal (a 4xx with a code) a hold made a moment ago is let go; `hold_expired` is the exception (it is already
 * gone). A failure that may or may not have landed (no answer, ambiguous, 5xx, `checkout_unavailable`) keeps it, so a retry
 * resumes the same hold.
 */
export const releasesHold = (error: unknown): boolean => {
  const code = refusalCode(error);
  return code !== null && code !== 'hold_expired';
};

// ---------------------------------------------------------------------------------------------
// "Online payment is off here": remembered for the session, so the button is not offered again
// ---------------------------------------------------------------------------------------------

export const OFF_KEY = 'hoyos.payments.online.off';
export const PENDING_KEY = 'hoyos.payments.online.pending';
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const session = (): Store | null => { try { return typeof sessionStorage === 'undefined' ? null : sessionStorage; } catch { return null; } };

const listeners = new Set<() => void>();
let off = false;
let offRead = false;
function readOff(store: Store | null = session()): boolean {
  if (!offRead) { try { off = store?.getItem(OFF_KEY) === '1'; } catch { off = false; } offRead = true; }
  return off;
}
export const onlineKnownOff = (): boolean => readOff();
export function markOnlineOff(store: Store | null = session()): void {
  off = true; offRead = true;
  try { store?.setItem(OFF_KEY, '1'); } catch { /* the memory flag still holds for this page */ }
  for (const l of listeners) l();
}
/** For tests: forget what was remembered. */
export function resetOnlineOff(store: Store | null = session()): void {
  off = false; offRead = false;
  try { store?.removeItem(OFF_KEY); } catch { /* ignore */ }
  for (const l of listeners) l();
}
// ---------------------------------------------------------------------------------------------
// The deployment's switch: the server's ONLINE_PAYMENTS_ENABLED=true, read from /app-config.json. Off until it says true.
// ---------------------------------------------------------------------------------------------

let enabled = false;
let flagLoad: Promise<boolean> | null = null;
/** Reads the switch once (cached); a failed read means off, and is tried again next time. */
export function onlinePaymentsEnabled(): Promise<boolean> {
  if (!flagLoad) {
    flagLoad = Promise.resolve().then(() => loadAppConfig()).then((c) => c.onlinePayments === true, () => false).then((on) => {
      const changed = on !== enabled; enabled = on;
      if (!on) flagLoad = null;
      if (changed) for (const l of listeners) l();
      return on;
    });
  }
  return flagLoad;
}
/** For tests: the switch as if the config said so. */
export function setOnlinePaymentsForTest(on: boolean): void { enabled = on; flagLoad = Promise.resolve(on); for (const l of listeners) l(); }
const flagOn = (): boolean => enabled;
function subscribeFlag(l: () => void): () => void { listeners.add(l); void onlinePaymentsEnabled(); return () => { listeners.delete(l); }; }
/** True while the option may be offered: the deployment turned online payments on, and Company OS has not said it is off here. */
export function useOnlineAvailable(): boolean {
  const on = useSyncExternalStore(subscribeFlag, flagOn, () => false);
  const off = useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, onlineKnownOff, () => false);
  return on && !off;
}

// ---------------------------------------------------------------------------------------------
// The reference kept before leaving, read on return
// ---------------------------------------------------------------------------------------------

export interface PendingCheckout { reference: string; bookingId: string | null; at: number }
export function rememberCheckout(c: { reference: string; bookingId?: string | null }, now = Date.now(), store: Store | null = session()): void {
  try { store?.setItem(PENDING_KEY, JSON.stringify({ reference: c.reference, bookingId: c.bookingId ?? null, at: now } satisfies PendingCheckout)); } catch { /* the link carries the reference too */ }
}
export function recalledCheckout(store: Store | null = session()): PendingCheckout | null {
  try {
    const v = JSON.parse(store?.getItem(PENDING_KEY) ?? 'null') as Partial<PendingCheckout> | null;
    const reference = cleanReference(v?.reference);
    return reference ? { reference, bookingId: typeof v?.bookingId === 'string' ? v.bookingId : null, at: Number(v?.at) || 0 } : null;
  } catch { return null; }
}
export function forgetCheckout(store: Store | null = session()): void { try { store?.removeItem(PENDING_KEY); } catch { /* ignore */ } }
/** The reference to follow: the link's, else the one kept before leaving. */
/**
 * The reference in the address the gateway sent the customer back to: `?ref=…` before the hash (`/?ref=X#/app/pay/return`),
 * or a query inside the hash (`#/app/pay/return?ref=X`). The gateway's own `id` is read but never trusted.
 */
export function referenceFromLocation(search: string, hash: string): string | null {
  const inHash = hash.includes('?') ? hash.slice(hash.indexOf('?')) : '';
  for (const q of [search, inHash]) {
    const ref = cleanReference(new URLSearchParams(q).get('ref'));
    if (ref) return ref;
  }
  return null;
}
export const returnReference = (fromLink: string | null | undefined, store: Store | null = session()): string | null =>
  cleanReference(fromLink) ?? recalledCheckout(store)?.reference ?? null;

// ---------------------------------------------------------------------------------------------
// The return page: server state → what the customer sees
// ---------------------------------------------------------------------------------------------

export const POLL_MS = 3_000;
/** After this long without an answer that settles it, the page says "we are still confirming" and stops polling. */
export const GIVE_UP_MS = 120_000;
export type ReturnView = 'expired' | 'confirmed' | 'waiting' | 'failed' | 'attention' | 'still_confirming' | 'not_found';

export function returnView(status: Pick<CheckoutStatus, 'state'> | null, elapsedMs: number, error: unknown = null): ReturnView {
  if (status) {
    switch (status.state) {
      case 'confirmed': return 'confirmed';
      case 'attention': return 'attention';
      case 'failed': return 'failed';
      case 'expired': return 'expired';
      default: return elapsedMs >= GIVE_UP_MS ? 'still_confirming' : 'waiting';
    }
  }
  // Not the customer's checkout, or no such reference: said once, never retried.
  if (error && (errorCode(error) === 'not_found' || (error as { status?: number }).status === 404)) return 'not_found';
  // A refusal that will not change (signed out, another account: 403, 401) is not waited out.
  const st = (error as { status?: number } | null)?.status;
  if (typeof st === 'number' && st >= 400 && st < 500) return 'still_confirming';
  // No answer yet (first read, or the network blipped): keep waiting until the time is up.
  return elapsedMs >= GIVE_UP_MS ? 'still_confirming' : 'waiting';
}
/** Polling goes on only while the view can still change. */
export const keepPolling = (view: ReturnView): boolean => view === 'waiting';
