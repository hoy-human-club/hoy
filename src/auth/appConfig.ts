import { applyBookingPause, validBookingPause } from '../data/publicBookingCutoff';

/**
 * The browser's public settings in the production build (H-2): the Hoy server answers `GET /app-config.json` with the
 * tenant, the API base and the Clerk publishable key of its environment, so one build serves test and production.
 * Read once and cached; a malformed answer is refused rather than half-used (a wrong key or base would send tokens
 * somewhere else).
 */
export interface AppConfig {
  tenant: string;
  /** Same-origin path the Hoy server proxies to Company OS, e.g. `/api/cos`. */
  apiBase: string;
  clerkPublishableKey: string;
  environment: string;
  /** Meta Pixel for the public website's consented page events; absent means no tracking in this environment. */
  metaPixelId?: string;
  /** Online payments are switched on in this environment (the server's ONLINE_PAYMENTS_ENABLED=true). Absent = dormant. */
  onlinePayments?: true;
  /** The online-booking pause the web server publishes (PUBLIC_BOOKING_CLOSED_FROM): a YYYY-MM-DD, or `off`. Absent = the built-in pause. */
  publicBookingClosedFrom?: string;
}

export function parseAppConfig(raw: unknown): AppConfig {
  if (!raw || typeof raw !== 'object') throw new Error('app_config_invalid');
  const v = raw as Record<string, unknown>;
  const tenant = typeof v.tenant === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(v.tenant) ? v.tenant : null;
  // A path on this origin only: an absolute or protocol-relative base would carry the session token off-site.
  const apiBase = typeof v.apiBase === 'string' && /^\/[A-Za-z0-9/_-]*$/.test(v.apiBase) && !v.apiBase.startsWith('//') ? v.apiBase.replace(/\/+$/, '') : null;
  const key = typeof v.clerkPublishableKey === 'string' && /^pk_(test|live)_[A-Za-z0-9$=+/_-]+$/.test(v.clerkPublishableKey) ? v.clerkPublishableKey : null;
  const environment = typeof v.environment === 'string' && v.environment.length <= 40 ? v.environment : 'unknown';
  if (!tenant || !apiBase || !key) throw new Error('app_config_invalid');
  const metaPixelId = typeof v.metaPixelId === 'string' && /^\d{10,20}$/.test(v.metaPixelId) ? v.metaPixelId : null;
  return { tenant, apiBase, clerkPublishableKey: key, environment, ...(metaPixelId ? { metaPixelId } : {}), ...(v.onlinePayments === true ? { onlinePayments: true as const } : {}), ...(validBookingPause(v.publicBookingClosedFrom) ? { publicBookingClosedFrom: v.publicBookingClosedFrom } : {}) };
}

let pending: Promise<AppConfig> | null = null;

/** Cached; a failed read is forgotten so a retry fetches again. */
export function loadAppConfig(fetchImpl: typeof fetch = fetch): Promise<AppConfig> {
  if (!pending) {
    pending = fetchImpl(new URL('app-config.json', document.baseURI).href, { cache: 'no-store', credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error('app_config_unavailable');
        const config = parseAppConfig(await res.json());
        applyBookingPause(config.publicBookingClosedFrom);
        return config;
      });
    pending.then(() => { for (const l of loadedListeners) { try { l(); } catch { /* a listener's failure is its own */ } } }, () => { pending = null; });
  }
  return pending;
}

const loadedListeners = new Set<() => void>();
/** Called after each successful read of `/app-config.json` (the first, or a retry after a failure). */
export function onAppConfigLoaded(listener: () => void): () => void {
  loadedListeners.add(listener);
  return () => { loadedListeners.delete(listener); };
}

/** `/api/cos/t/<tenant><path>`: every Company OS call goes through the Hoy server. */
export const cosPath = (config: AppConfig, path: `/${string}`): string => `${config.apiBase}/t/${config.tenant}${path}`;
