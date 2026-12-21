// The Hoy server's request handler. On the test site every request meets the passphrase gate first (testGate.mjs, off on
// production and locally). Then these jobs, nothing else:
//   /health              liveness for Railway (and the release it is running);
//   /app-config.json     the browser's public settings (tenant, API base, Clerk publishable key, the go-live switch);
//   /api/cos/*           a signed-in user's call, checked against Clerk, forwarded to Company OS on the
//                        private network with the same token as the bearer; signed out, only the website's
//                        public reads (PUBLIC_ENTITIES), sent with the server's own read-only identity;
//   GET /files/<id>      a stored file (e.g. a transfer receipt), streamed from storage after the API has
//                        checked the user may read it; the signed storage link never reaches the browser;
//   GET /media/<id>      a public image (a teacher's photo, the payment QR) for anyone, streamed the same way, asked for
//                        with the server's read identity, so the `public_site` policy in Company OS decides;
//   /private-docs/*      the Hub's docs and source documents, for a signed-in super admin only (docsGate.mjs);
//   POST /webhooks/resend Resend's delivery webhook, forwarded byte for byte to the API, which checks
//                        the signature;
//   POST /webhooks/payments/wompi  the payment gateway's notification, forwarded byte for byte (raw body, content-type and
//                        x-event-checksum) to the API's /webhooks/payments/wompi, which checks the signature and asks
//                        the gateway; its answer comes back as is. Never logs the body or the headers;
//   the public website   real Spanish paths (/, /nosotros, /clases/<slug>, …; seo.mjs, lane H-SEO): index.html with
//                        each page's tags and JSON-LD; sitemap.xml, robots.txt; old /site/<x> → 301; www → apex 301;
//   /coming-soon         a redirect to the same route after the `#`, so an address typed without it still arrives;
//   everything else      the built frontend in dist/ (the app keeps HashRouter); any other path is a 404.
// No framework: node:http only. Clerk verification is injected (see clerk.mjs) so tests can fake it.
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { extname, resolve, sep } from 'node:path';
import { createGzip } from 'node:zlib';
import { createDocsGate, DOCS_PREFIX } from './docsGate.mjs';
import { createTestGate } from './testGate.mjs';
import { CANONICAL_ORIGIN, createSeo, wwwLocation } from './seo.mjs';

/**
 * Company OS routes a visitor without a session may reach (method + path after `/t/<tenant>`), e.g.
 * `{ method: 'GET', path: '/signup' }`. Only routes the API itself serves without a session belong here.
 * Today there are none: even `GET /signup` authenticates first (ADR 0038, so tenant slugs can't be
 * enumerated), so every call needs a verified Clerk session here before it reaches the private network.
 */
export const ANONYMOUS_ROUTES = [];

/**
 * What a visitor without a session may read (lane F, ADR 0029): the website's timetable, coaches, rooms and products,
 * through `POST /query` or `GET /api/<entity>[/<id>]`. The server sends these with its own read-only service identity
 * (`COMPANY_OS_READ_TOKEN`, role `public_site`), whose policies and field lists in Company OS decide the rows and
 * fields (the private class, people's contact details and who booked never come back). Nothing else is forwarded
 * signed out, and the visitor's own headers never become an identity. Without the token, signed-out reads stay 401.
 */
// Lane H2: the studio's public settings record and the holiday hours (recipe policies). The public site reads no bookings (decision R4).
export const PUBLIC_ENTITIES = new Set(['occurrence', 'schedule', 'resource', 'coach', 'product', 'setting', 'hours_override']);
/** A public query is a small JSON QuerySpec: read whole (to check its entity) only up to this size. */
const PUBLIC_QUERY_LIMIT = 16 * 1024;
/** The largest public answer the server rewrites (the settings record). */
const TRANSFORM_LIMIT = 2 * 1024 * 1024;
const PUBLIC_QUERY_READ_MS = 10_000;

/**
 * Never forwarded, signed in or not (first segment after `/t/<tenant>`): the API's dev login hands out tokens, and
 * /public-files answers with a storage link, which stays on this server (the browser gets the bytes from /media/<id>).
 */
const BLOCKED_SECTIONS = new Set(['auth', 'public-files']);

const PROXY_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** The only browser headers that reach Company OS. Authorization is set by us, from the verified token. */
const FORWARD_REQUEST_HEADERS = ['accept', 'accept-language', 'content-type', 'content-length', 'idempotency-key', 'if-match', 'if-none-match'];
/** The webhook's signature headers (Svix) plus what describes the body. */
const WEBHOOK_HEADERS = ['content-type', 'content-length', 'svix-id', 'svix-timestamp', 'svix-signature', 'user-agent'];
/** The payment gateway notification's headers: what describes the body, and the gateway's checksum. Nothing else is forwarded. */
const PAYMENT_WEBHOOK_HEADERS = ['content-type', 'content-length', 'x-event-checksum', 'user-agent'];
/** A gateway notification is a small JSON event: anything bigger than this is refused (and never more than WEBHOOK_BODY_LIMIT_BYTES). */
export const PAYMENT_WEBHOOK_LIMIT = 100 * 1024;
/** The API answers a notification at once (it only checks the signature, then asks the gateway); a slow upstream is cut after this. */
const PAYMENT_WEBHOOK_UPSTREAM_MS = 15_000;
/** Upstream response headers that never reach the browser. */
const DROP_RESPONSE_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'set-cookie', 'access-control-allow-origin', 'access-control-allow-credentials', 'access-control-allow-headers',
  'access-control-allow-methods', 'access-control-expose-headers', 'access-control-max-age',
]);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.webm': 'video/webm', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.pdf': 'application/pdf', '.csv': 'text/csv; charset=utf-8',
};
const HTML_CSP = "object-src 'none'; base-uri 'self'; frame-ancestors 'self'";
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.map', '.md', '.txt', '.xml', '.webmanifest', '.svg', '.csv']);

/**
 * @param {import('./config.mjs').ServerConfig} config
 * @param {{ verifySession: (token: string) => Promise<{ userId: string }> , log?: (entry: object) => void, now?: () => number }} deps
 *   verifySession resolves for a valid Clerk session token and rejects otherwise. now: the test gate's clock.
 */
export async function createHandler(config, deps) {
  deps = { takePublicRead: publicReadLimiter(config.publicReadRate ?? { perSecond: 20, burst: 120 }), mediaSlots: concurrencyLimiter(config.mediaConcurrency ?? MEDIA_CONCURRENCY), ...deps };
  const distDir = resolve(config.distDir);
  const release = await readFile(resolve(distDir, 'release.json'), 'utf8').then(JSON.parse, () => null);
  const log = deps.log ?? ((entry) => console.log(JSON.stringify(entry)));
  // Lane Y6: the Hub's docs, manual, kanban and source documents, for a signed-in super admin only (docsGate.mjs).
  const docsGate = await createDocsGate(config, { verifySession: deps.verifySession, fetchMe: deps.fetchMe, log });
  // The test site's passphrase gate (playbook rule D5).
  const testGate = createTestGate(config.testGate, { now: deps.now, readBody, closeIfUnread });
  // Lane H-SEO (D11): the public website's pages, sitemap, robots and old addresses.
  const indexFile = resolve(distDir, 'index.html');
  const seo = createSeo(config, {
    now: deps.now,
    readTemplate: () => readFile(indexFile, 'utf8').catch(() => null),
    headers: () => ({ 'Content-Security-Policy': HTML_CSP }),
  });
  // The hosts whose www redirects to them: the indexed one and this deployment's own (APP_URL).
  const siteHosts = [...new Set([new URL(CANONICAL_ORIGIN).host, ...(config.authorizedParties ?? []).map((o) => new URL(o).host)])];
  const wwwHeaders = config.environment === 'production' && !config.testGate?.on
    ? { 'Cache-Control': 'public, max-age=3600' }
    : { 'Cache-Control': 'private, max-age=3600', 'X-Robots-Tag': 'noindex, nofollow' };
  const appConfig = JSON.stringify({
    tenant: config.tenant,
    apiBase: '/api/cos',
    clerkPublishableKey: config.clerkPublishableKey ?? null,
    environment: config.environment,
    launch: config.launch,
    ...(config.metaPixelId ? { metaPixelId: config.metaPixelId } : {}),
    // Present only when ONLINE_PAYMENTS_ENABLED=true; absent = dormant (today's site, byte for byte).
    ...(config.onlinePayments ? { onlinePayments: true } : {}),
    // Present only when PUBLIC_BOOKING_CLOSED_FROM is a real date or "off"; absent = the browser's built-in pause.
    ...(config.bookingPause ? { publicBookingClosedFrom: config.bookingPause } : {}),
  });

  return async function handle(req, res) {
    const started = Date.now();
    const [rawPath, rawQuery] = splitUrl(req.url ?? '/');
    securityHeaders(req, res);
    try {
      // D11: the apex is the indexed host; a request on www goes there first, before the test gate.
      const apex = wwwLocation(header(req.headers.host), req.url, siteHosts);
      if (apex) {
        res.writeHead(req.method === 'GET' || req.method === 'HEAD' ? 301 : 308, { Location: apex, ...wwwHeaders });
        return res.end();
      }
      if (await testGate(req, res, rawPath)) return;
      if (rawPath.startsWith('/api/test/wompi/')) {
        if (config.environment !== 'test' || !config.testGate?.on || !deps.checkoutPilot)
          return sendError(res, 404, 'not_found');
        return await deps.checkoutPilot(req, res);
      }
      if (rawPath === '/health') return health(req, res, release);
      if (rawPath === '/app-config.json') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method_not_allowed');
        return sendJson(res, 200, null, appConfig, req.method === 'HEAD');
      }
      if (rawPath === '/webhooks/resend') {
        await webhook(req, res, config);
        return log({ event: 'webhook.resend', status: res.statusCode, ms: Date.now() - started });
      }
      if (rawPath === '/webhooks/payments/wompi') {
        // The body and the headers carry the payer's data and the signature: only the outcome is logged.
        await paymentWebhook(req, res, config);
        return log({ event: 'webhook.payments.wompi', status: res.statusCode, ms: Date.now() - started });
      }
      if (rawPath === '/api/cos' || rawPath.startsWith('/api/cos/')) {
        const route = await proxy(req, res, config, deps, rawPath.slice('/api/cos'.length), rawQuery);
        return log({ event: 'api.cos', method: req.method, route, status: res.statusCode, ms: Date.now() - started, ...(res.public ? { public: true } : {}), ...(res.staleSession ? { staleSession: true } : {}) });
      }
      if (rawPath === '/files' || rawPath.startsWith('/files/')) {
        const outcome = await file(req, res, config, deps, rawPath.slice('/files'.length));
        return log({ event: 'file', outcome, status: res.statusCode, ms: Date.now() - started });
      }
      if (rawPath === '/media' || rawPath.startsWith('/media/')) {
        const outcome = await media(req, res, config, deps, rawPath.slice('/media'.length));
        return log({ event: 'media', outcome, status: res.statusCode, ms: Date.now() - started, ...(res.upstreamStatus ? { upstream: res.upstreamStatus } : {}) });
      }
      if (rawPath === DOCS_PREFIX || rawPath.startsWith(`${DOCS_PREFIX}/`)) return await docsGate(req, res, rawPath.slice(DOCS_PREFIX.length));
      if (rawPath.startsWith('/api/') || rawPath.startsWith('/webhooks/')) return sendError(res, 404, 'not_found');
      if (await seo(req, res, rawPath, rawQuery)) return;
      const route = hashRoute(req.method, rawPath, rawQuery);
      if (route) {
        res.writeHead(302, { Location: route, 'Cache-Control': 'no-cache' });
        return res.end();
      }
      return await serveStatic(req, res, distDir, rawPath, rawQuery, config.testGate?.on ? 'private' : 'public');
    } catch (err) {
      log({ event: 'server.error', message: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) sendError(res, 500, 'server_error');
      else res.destroy();
    }
  };
}

// ---------------------------------------------------------------------------------------------
// /health and shared response helpers
// ---------------------------------------------------------------------------------------------

/**
 * `/coming-soon` is a hash route (`/#/coming-soon`), so the address typed without the `#` would be a 404. A 302. (The
 * website's `/site/<x>` addresses moved to real paths in lane H-SEO: seo.mjs answers them with a 301.) A plain query
 * string passes, undecoded; anything else is dropped.
 */
function hashRoute(method, rawPath, rawQuery) {
  if (method !== 'GET' && method !== 'HEAD') return null;
  const path = rawPath === '/coming-soon' ? rawPath : null;
  if (!path) return null;
  return `/#${path}${/^\?[A-Za-z0-9._~=&+-]{1,512}$/.test(rawQuery) ? rawQuery : ''}`;
}

function health(req, res, release) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method_not_allowed');
  const body = JSON.stringify({ ok: true, version: release?.version ?? null, commit: release?.sourceCommit ?? null });
  return sendJson(res, 200, null, body, req.method === 'HEAD');
}

function securityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // The hub's DeviceFrame shows the app in a same-origin iframe; nobody else may frame it.
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (header(req.headers['x-forwarded-proto']) === 'https') res.setHeader('Strict-Transport-Security', 'max-age=15552000');
}

function sendJson(res, status, error, body = JSON.stringify({ error }), headOnly = false) {
  closeIfUnread(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(headOnly ? undefined : body);
}

const sendError = (res, status, error) => sendJson(res, status, error);

/** After an early answer, how much of the unread body is still discarded so the client can read it. */
const LINGER_BYTES = 1024 * 1024;
const LINGER_MS = 1000;

/**
 * Answering before the request body has been read: Node would otherwise read (and throw away) the rest,
 * which a client could make endless. A bounded linger instead: whatever still arrives is discarded up
 * to LINGER_BYTES (then reading stops), and the connection is closed after LINGER_MS. (No
 * `Connection: close` header: Node then tears the socket down as soon as the answer is flushed, and a
 * client still sending gets a reset instead of the answer.)
 */
function closeIfUnread(res) {
  const req = res.req;
  if (!req || req.complete) return;
  res.once('finish', () => {
    const socket = req.socket;
    let discarded = 0;
    req.on('data', (chunk) => {
      discarded += chunk.length;
      if (discarded > LINGER_BYTES) req.pause();
    });
    req.resume();
    setTimeout(() => socket.destroy(), LINGER_MS).unref();
  });
}

const header = (v) => (Array.isArray(v) ? v[0] : v);

function splitUrl(url) {
  const q = url.indexOf('?');
  return q === -1 ? [url, ''] : [url.slice(0, q), url.slice(q)];
}

// ---------------------------------------------------------------------------------------------
// /api/cos/* → Company OS
// ---------------------------------------------------------------------------------------------

/** Returns the route shape for the log (`/t/<tenant>/<first segment>`), never ids or the query. */
async function proxy(req, res, config, deps, rest, query) {
  const segments = safeSegments(rest);
  const tenantPrefix = `/t/${config.tenant}`;
  if (!segments || segments[0] !== 't' || segments[1] !== config.tenant || segments.length < 3) {
    sendError(res, 404, 'not_found');
    return 'refused';
  }
  const route = `${tenantPrefix}/${segments[2]}`;
  const tail = rest.slice(tenantPrefix.length);
  // The private download link stays on this server (IN-028): the browser gets the bytes from /files/<id>.
  if (BLOCKED_SECTIONS.has(segments[2].toLowerCase()) || (segments[2].toLowerCase() === 'files' && segments[4]?.toLowerCase() === 'url')) {
    sendError(res, 404, 'not_found');
    return route;
  }
  if (!PROXY_METHODS.has(req.method)) {
    sendError(res, 405, 'method_not_allowed');
    return route;
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && (Number(header(req.headers['content-length']) ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined)) {
    sendError(res, 400, 'body_not_allowed');
    return route;
  }
  const declared = Number(header(req.headers['content-length']) ?? 0);
  if (declared > config.proxyBodyLimit) {
    sendError(res, 413, 'payload_too_large');
    return route;
  }

  const token = bearer(req.headers.authorization);
  if (token === undefined) {
    // No session: the website's public reads, with the server's own identity; then the routes the API serves to anyone.
    if (config.companyOsReadToken && publicRead(req.method, segments.slice(2))) {
      await publicProxy(req, res, config, deps, rest + query, segments[2] === 'query');
      return route;
    }
    if (!ANONYMOUS_ROUTES.some((r) => r.method === req.method && r.path === tail)) {
      sendError(res, 401, 'unauthorized');
      return route;
    }
  } else {
    let valid = true;
    try {
      await deps.verifySession(token);
    } catch {
      valid = false;
    }
    if (!valid) {
      // Lane Y2 (test-hoy, 2026-11-01): an expired or invalid session on a website read is answered as signed out, with
      // the server's read identity (the visitor's token is dropped); every other route still answers 401.
      if (config.companyOsReadToken && publicRead(req.method, segments.slice(2))) {
        res.staleSession = true;
        res.setHeader('X-Hoy-Session', 'stale');
        await publicProxy(req, res, config, deps, rest + query, segments[2] === 'query');
        return route;
      }
      sendError(res, 401, 'unauthorized');
      return route;
    }
  }

  const headers = pick(req.headers, FORWARD_REQUEST_HEADERS);
  if (req.method === 'GET' || req.method === 'HEAD') delete headers['content-length'];
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  Object.assign(headers, clientHeaders(req));

  await forward(res, config, { method: req.method, path: rest + query, headers, body: req, limit: config.proxyBodyLimit });
  return route;
}

/** `POST /query` or `GET /api/<public entity>[/<id>]` (the path after `/t/<tenant>`, as decoded segments). */
function publicRead(method, after) {
  if (method === 'POST') return after.length === 1 && after[0] === 'query';
  if (method === 'GET') return after[0] === 'api' && (after.length === 2 || after.length === 3) && PUBLIC_ENTITIES.has(after[1]);
  return false;
}

/**
 * A visitor's public read: limited per visitor, a query read whole and refused unless it names a public entity, then
 * forwarded with the server's read identity and only the browser headers any call may carry.
 */
async function publicProxy(req, res, config, deps, path, isQuery) {
  const client = header(req.headers['x-real-ip']) ?? req.socket.remoteAddress ?? '';
  if (!deps.takePublicRead(client)) return sendError(res, 429, 'rate_limited');
  let body;
  if (isQuery) {
    if (Number(header(req.headers['content-length']) ?? 0) > PUBLIC_QUERY_LIMIT) return sendError(res, 413, 'payload_too_large');
    body = await readBody(req, PUBLIC_QUERY_LIMIT, PUBLIC_QUERY_READ_MS);
    if (body === 'too_large') return sendError(res, 413, 'payload_too_large');
    if (body === 'too_slow') return sendError(res, 408, 'request_timeout');
    let spec;
    try { spec = JSON.parse(body.toString('utf8')); } catch { spec = null; }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || typeof spec.entity !== 'string' || !PUBLIC_ENTITIES.has(spec.entity)) {
      return sendError(res, 401, 'unauthorized');
    }
  }
  const headers = pick(req.headers, FORWARD_REQUEST_HEADERS);
  delete headers['content-length'];
  if (body) headers['content-length'] = String(body.length);
  headers.authorization = `Bearer ${config.companyOsReadToken}`;
  Object.assign(headers, clientHeaders(req));
  res.public = true;
  // Lane H2, defence in depth: a studio_settings row saved before the settings split (decision F-01) may still hold
  // the pay data until Administration saves once (runbook 13c); a visitor never gets those sections.
  const entity = isQuery ? JSON.parse(body.toString('utf8')).entity : decodeURIComponent(path.split('?')[0].match(/\/api\/([^/]+)/)?.[1] ?? '');
  const transform = entity === 'setting' ? stripPrivateSettings : undefined;
  await forward(res, config, { method: req.method, path, headers, body: body ?? req, limit: PUBLIC_QUERY_LIMIT, transform });
}

/** The settings sections only Administration and Finance read (Hoy src/data/companyos/settingsSplit.ts). */
const PRIVATE_SETTINGS_SECTIONS = ['payroll', 'integrations'];
const PRIVATE_SETTINGS_CONTACTS = ['payroll', 'coordinator', 'owner'];
/** A public settings answer without the private sections, whatever the stored row holds. */
export function stripPrivateSettings(answer) {
  const clean = (rec) => {
    const value = rec?.data?.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return rec;
    const out = { ...value };
    for (const k of PRIVATE_SETTINGS_SECTIONS) delete out[k];
    if (out.contacts && typeof out.contacts === 'object') {
      out.contacts = { ...out.contacts };
      for (const k of PRIVATE_SETTINGS_CONTACTS) delete out.contacts[k];
    }
    return { ...rec, data: { ...rec.data, value: out } };
  };
  if (!answer || typeof answer !== 'object') return answer;
  if (Array.isArray(answer.data)) return { ...answer, data: answer.data.map(clean) };
  if (answer.data && typeof answer.data === 'object') return { ...answer, data: clean(answer.data) };
  return answer;
}

/**
 * The public reads' limits: one token bucket per visitor address, so one visitor can't spend the rest's share, and one
 * for all visitors together, kept below the read identity's own limit in Company OS (ADR 0029 §7: 200/s, burst 500)
 * so the site degrades for the excess instead of being cut off for everyone. In memory, per instance. Past `max`
 * visitors, idle ones (bucket full again) are forgotten first; a busy visitor is never reset by others.
 */
export function publicReadLimiter({ perSecond, burst, totalPerSecond = 150, totalBurst = 400 }, max = 10_000) {
  const buckets = new Map();
  const refill = (b, now, rate, cap) => {
    b.tokens = Math.min(cap, b.tokens + (Math.max(0, now - b.at) / 1000) * rate);
    b.at = now;
  };
  const total = { tokens: totalBurst, at: Date.now() };
  return (client, now = Date.now()) => {
    if (buckets.size >= max && !buckets.has(client)) {
      for (const [k, b] of buckets) {
        refill(b, now, perSecond, burst);
        if (b.tokens >= burst) buckets.delete(k);
      }
      if (buckets.size >= max) return false;
    }
    const b = buckets.get(client) ?? { tokens: burst, at: now };
    refill(b, now, perSecond, burst);
    buckets.set(client, b);
    if (b.tokens < 1) return false;
    refill(total, now, totalPerSecond, totalBurst);
    if (total.tokens < 1) return false;
    b.tokens -= 1;
    total.tokens -= 1;
    return true;
  };
}

/**
 * The visitor's address as Railway's edge saw it (it sets X-Real-IP); never the browser's own
 * X-Forwarded-For, which anyone can write.
 */
function clientHeaders(req) {
  const client = header(req.headers['x-real-ip']) ?? req.socket.remoteAddress ?? '';
  return { 'x-forwarded-for': client, 'x-real-ip': client, 'x-forwarded-proto': header(req.headers['x-forwarded-proto']) ?? 'http' };
}

/** `Bearer <token>` → token; no header → undefined; anything else → '' (fails verification). */
function bearer(value) {
  const v = header(value);
  if (v === undefined) return undefined;
  const m = /^Bearer ([A-Za-z0-9._~+/=-]+)$/i.exec(v.trim());
  return m ? m[1] : '';
}

/**
 * The path's segments, decoded, or null when any could escape the tenant once the API (or anything
 * between) normalises it: empty segments, `.`/`..`, encoded or literal slashes and backslashes, NUL.
 */
function safeSegments(rest) {
  if (!rest.startsWith('/')) return null;
  const parts = rest.slice(1).split('/');
  const out = [];
  for (const part of parts) {
    let decoded;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (decoded === '' || decoded === '.' || decoded === '..' || /[/\\\0]/.test(decoded) || part.includes('\\')) return null;
    out.push(decoded);
  }
  return out;
}

function pick(source, names) {
  const out = {};
  for (const n of names) {
    const v = header(source[n]);
    if (v !== undefined && v !== '') out[n] = v;
  }
  return out;
}

/**
 * One request to Company OS. `body` is a stream (piped with a byte limit) or a Buffer. The answer is
 * streamed back with hop-by-hop, cookie and CORS headers removed; user data is never cacheable.
 */
function forward(res, config, { method, path, headers, body, limit, transform }) {
  return new Promise((done) => {
    const target = new URL(config.companyOsUrl.replace(/\/+$/, '') + path);
    const client = target.protocol === 'https:' ? https : http;
    let finished = false;
    const finish = () => {
      if (!finished) {
        finished = true;
        done();
      }
    };
    const upstream = client.request(target, { method, headers, timeout: config.upstreamTimeoutMs }, (answer) => {
      const out = {};
      for (const [k, v] of Object.entries(answer.headers)) if (!DROP_RESPONSE_HEADERS.has(k)) out[k] = v;
      // A signed-in user's data: never stored by the browser or anything in between, whatever the API says.
      out['cache-control'] = 'private, no-store';
      if (transform && (answer.statusCode ?? 502) === 200) {
        // A JSON answer to rewrite: read whole (bounded), rewritten, sent; anything unreadable is refused, never passed.
        const chunks = [];
        let size = 0;
        answer.on('data', (c) => { size += c.length; if (size > TRANSFORM_LIMIT) { answer.destroy(); } else chunks.push(c); });
        answer.on('end', () => {
          let text;
          try { text = JSON.stringify(transform(JSON.parse(Buffer.concat(chunks).toString('utf8')))); } catch { text = null; }
          delete out['content-length'];
          if (text === null) sendError(res, 502, 'upstream_unavailable');
          else { res.writeHead(200, { ...out, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }); res.end(text); }
          finish();
        });
        answer.on('error', () => { res.destroy(); finish(); });
        answer.on('close', () => { if (size > TRANSFORM_LIMIT && !res.headersSent) { sendError(res, 502, 'upstream_unavailable'); finish(); } });
        return;
      }
      res.writeHead(answer.statusCode ?? 502, out);
      answer.pipe(res);
      answer.on('end', finish);
      answer.on('error', () => {
        res.destroy();
        finish();
      });
    });
    upstream.on('timeout', () => upstream.destroy(Object.assign(new Error('upstream timeout'), { code: 'UPSTREAM_TIMEOUT' })));
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        if (err.code === 'PAYLOAD_TOO_LARGE') sendError(res, 413, 'payload_too_large');
        else if (err.code === 'UPSTREAM_TIMEOUT') sendError(res, 504, 'upstream_timeout');
        else sendError(res, 502, 'upstream_unavailable');
      } else {
        res.destroy();
      }
      finish();
    });
    // The browser went away: stop the upstream call too.
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
      finish();
    });

    if (Buffer.isBuffer(body)) {
      upstream.end(body);
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      body.resume();
      upstream.end();
      return;
    }
    let seen = 0;
    body.on('data', (chunk) => {
      seen += chunk.length;
      if (seen > limit && !upstream.destroyed) {
        body.unpipe(upstream);
        body.pause();
        upstream.destroy(Object.assign(new Error('payload too large'), { code: 'PAYLOAD_TOO_LARGE' }));
      }
    });
    body.pipe(upstream);
  });
}

// ---------------------------------------------------------------------------------------------
// GET /files/<id> → the API's download link → the bytes (IN-028: this server serves every file)
// ---------------------------------------------------------------------------------------------

const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The API's `{ url, expiresIn }` answer is tiny; anything bigger is not it. */
const LINK_ANSWER_LIMIT = 16 * 1024;
/** Shown in the browser. Anything else (SVG, HTML, PDF, unknown) is downloaded, never rendered on this origin. */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);
const REFUSAL_CODES = { 400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict' };

/**
 * Asks the API for the file's download link with the user's own token (so the API's read permission
 * decides, and audits it), then streams the bytes from storage. The link, the storage host's headers and
 * its error bodies stay on this server. One deadline (FILE_TIMEOUT_MS) covers both calls and the stream;
 * a file over FILE_SIZE_LIMIT_BYTES is refused, or cut off if storage didn't declare its size.
 * Returns the outcome for the log (never the id or the link).
 */
async function file(req, res, config, deps, rest) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendError(res, 405, 'method_not_allowed');
    return 'refused';
  }
  const id = rest.slice(1);
  if (!rest.startsWith('/') || !FILE_ID.test(id)) {
    sendError(res, 404, 'not_found');
    return 'refused';
  }
  if (Number(header(req.headers['content-length']) ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined) {
    sendError(res, 400, 'body_not_allowed');
    return 'refused';
  }
  const token = bearer(req.headers.authorization);
  if (!token) {
    sendError(res, 401, 'unauthorized');
    return 'refused';
  }

  return withDeadline(res, config, async (abort, deadline) => {
    const verified = await Promise.race([
      deps.verifySession(token).then(() => true, () => false),
      new Promise((done) => abort.signal.addEventListener('abort', () => done(null), { once: true })),
    ]);
    if (verified === null) throw new Error('session check timed out');
    if (!verified) {
      sendError(res, 401, 'unauthorized');
      return 'refused';
    }
    return linkThenBytes(req, res, config, abort, deadline, {
      linkPath: `/files/${id}/url`,
      token,
      refuse: (status, code) => sendError(res, status, typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : REFUSAL_CODES[status] ?? 'refused'),
      headers: (type) => {
        const inline = INLINE_TYPES.has(type);
        return {
          'Content-Type': inline ? type : 'application/octet-stream',
          'Content-Disposition': inline ? 'inline' : 'attachment',
          'Cache-Control': 'private, no-store',
          'Cross-Origin-Resource-Policy': 'same-origin',
        };
      },
    });
  });
}

/**
 * How long a browser may keep a public image. A replaced image gets a new id, and the old file is deleted, but a copy
 * already kept stays until this runs out, so it is short: an old bank QR must not linger.
 */
const MEDIA_MAX_AGE_S = 300;
/** Behind the test gate only the browser that passed it may keep an image, as with the site's own files. */
export function mediaCacheControl(config) {
  return `${config.testGate?.on ? 'private' : 'public'}, max-age=${MEDIA_MAX_AGE_S}`;
}

/**
 * GET /media/<id>: a public image (a teacher's photo, the payment QR) for anyone, signed in or not. The server asks for
 * the published copy's link with its own read identity, so the `public_site` policy in Company OS decides which kinds
 * exist here and everything else is one 404; the visitor's token and cookies are never used. Limited like the public
 * reads. Only images: anything else stored is refused, never rendered or downloaded from this address.
 */
async function media(req, res, config, deps, rest) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendError(res, 405, 'method_not_allowed');
    return 'refused';
  }
  const id = rest.slice(1);
  if (!rest.startsWith('/') || !FILE_ID.test(id)) {
    sendError(res, 404, 'not_found');
    return 'refused';
  }
  if (Number(header(req.headers['content-length']) ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined) {
    sendError(res, 400, 'body_not_allowed');
    return 'refused';
  }
  if (!config.companyOsReadToken) {
    sendError(res, 404, 'not_found');
    return 'no_read_identity';
  }
  const client = header(req.headers['x-real-ip']) ?? req.socket.remoteAddress ?? '';
  if (!deps.takePublicRead(client)) {
    sendError(res, 429, 'rate_limited');
    return 'rate_limited';
  }
  // The rate above counts requests; this holds the bytes one address can have flowing at once.
  const release = deps.mediaSlots(client);
  if (!release) {
    sendError(res, 429, 'rate_limited');
    return 'too_many';
  }
  try {
    return await withDeadline(res, config, (abort, deadline) => linkThenBytes(req, res, config, abort, deadline, {
      linkPath: `/public-files/${id.toLowerCase()}/url`,
      token: config.companyOsReadToken,
      refuse: (status, code) => {
        // `/public-files` leaves out what the policy hides (404), and a read the role lacks is a 403: that is the file refused.
        // A copy just published may not be there yet: its own code, so a retry makes sense.
        if (status === 403 || status === 404) return void sendError(res, 404, code === 'file_not_ready' ? code : 'not_found');
        // The read identity refused (401) or the API too busy (429) says nothing about the file: not a 404 a browser believes.
        sendError(res, status === 429 ? 503 : 502, 'upstream_unavailable');
        return 'upstream_error';
      },
      headers: (type) => (INLINE_TYPES.has(type) ? {
        'Content-Type': type,
        'Content-Disposition': 'inline',
        'Cache-Control': mediaCacheControl(config),
        'Cross-Origin-Resource-Policy': 'same-origin',
      } : null),
    }));
  } finally {
    release();
  }
}

/** How many `/media` reads one address may have open at once: a page's images, not a scraper holding the bandwidth. */
const MEDIA_CONCURRENCY = 16;
/** Per address: a release function if there is room, else null. In memory, per instance; an address at zero is forgotten. */
export function concurrencyLimiter(max) {
  const open = new Map();
  return (client) => {
    const now = open.get(client) ?? 0;
    if (now >= max) return null;
    open.set(client, now + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (open.get(client) ?? 1) - 1;
      if (left > 0) open.set(client, left);
      else open.delete(client);
    };
  };
}

/** One deadline for all of `work`, the browser leaving aborts it too. Whatever it throws is answered as a timeout or a bad gateway. */
async function withDeadline(res, config, work) {
  const deadline = Date.now() + config.fileTimeoutMs;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), config.fileTimeoutMs);
  res.on('close', () => abort.abort());
  try {
    return await work(abort, deadline);
  } catch {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return abort.signal.aborted ? 'timeout' : 'storage_error';
    }
    if (abort.signal.aborted) sendError(res, 504, 'upstream_timeout');
    else sendError(res, 502, 'upstream_unavailable');
    return abort.signal.aborted ? 'timeout' : 'upstream_error';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The API's link for a file, then its bytes. `token` is who asks; `refuse(status, code)` answers the API's own 4xx;
 * `headers(type)` gives the answer's headers for a stored type, or null to refuse the file.
 */
async function linkThenBytes(req, res, config, abort, deadline, { linkPath, token, refuse, headers }) {
  // 1. The link, if the API lets this caller read the file.
  const linkUrl = new URL(`${config.companyOsUrl.replace(/\/+$/, '')}/t/${config.tenant}${linkPath}`);
  const answer = await get(linkUrl, { accept: 'application/json', authorization: `Bearer ${token}`, ...clientHeaders(req) }, abort.signal);
  const body = await readBody(answer, LINK_ANSWER_LIMIT, Math.max(1, deadline - Date.now()));
  if (body === 'too_slow') abort.abort();
  if (!Buffer.isBuffer(body)) throw new Error('link answer too large or slow');
  if (answer.statusCode !== 200) {
    const status = answer.statusCode ?? 502;
    res.upstreamStatus = status;
    if (status >= 400 && status < 500) {
      // The API's refusal, as it answered it: its machine code (e.g. `file_not_ready`), never its text.
      return refuse(status, parseJson(body)?.error) ?? 'refused';
    }
    sendError(res, status === 503 ? 503 : 502, status === 503 ? 'storage_not_configured' : 'upstream_unavailable');
    return 'upstream_error';
  }
  const link = storageLink(parseJson(body)?.url, config);
  if (!link) {
    sendError(res, 502, 'bad_file_link');
    return 'bad_link';
  }

  // 2. The bytes, with nothing of the browser's request and nothing of storage's headers but the type and size.
  const stored = await get(link, { accept: '*/*', 'accept-encoding': 'identity' }, abort.signal);
  if (stored.statusCode !== 200) {
    stored.resume();
    sendError(res, stored.statusCode === 404 ? 404 : 502, stored.statusCode === 404 ? 'not_found' : 'storage_error');
    return 'storage_error';
  }
  const declared = header(stored.headers['content-length']);
  const size = declared !== undefined && /^\d+$/.test(declared) ? Number(declared) : undefined;
  if (size !== undefined && size > config.fileSizeLimit) {
    stored.destroy();
    sendError(res, 502, 'file_too_large');
    return 'too_large';
  }
  const type = (header(stored.headers['content-type']) ?? '').split(';')[0].trim().toLowerCase();
  const answerHeaders = headers(type);
  if (!answerHeaders) {
    stored.destroy();
    sendError(res, 404, 'not_found');
    return 'not_an_image';
  }
  res.writeHead(200, {
    ...answerHeaders,
    // Even if storage lied about the type: no script, no plugin, no embedding by another site.
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    ...(size !== undefined ? { 'Content-Length': size } : {}),
  });
  return new Promise((settle) => {
    let seen = 0;
    // Whichever comes first decides the outcome. `/media` holds a slot until this settles, so the client leaving must end it.
    let settled = false;
    const done = (outcome) => { if (!settled) { settled = true; settle(outcome); } };
    const clientGone = () => { stored.destroy(); done('client_gone'); };
    if (res.destroyed) return clientGone();
    res.on('close', clientGone);
    stored.on('data', (chunk) => {
      seen += chunk.length;
      if (seen > config.fileSizeLimit) {
        // Undeclared size past the cap: the answer has started, so cut it off (the browser sees a failed download).
        stored.destroy();
        res.destroy();
        done('too_large');
      }
    });
    stored.on('error', () => {
      res.destroy();
      done(!abort.signal.aborted ? 'storage_error' : Date.now() >= deadline ? 'timeout' : 'client_gone');
    });
    stored.on('end', () => { done('served'); });
    stored.pipe(res);
  });
}

/** One GET; resolves with the answer (any status), rejects on a network error or when `signal` aborts. */
function get(url, headers, signal) {
  return new Promise((done, fail) => {
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, { method: 'GET', headers, signal }, done);
    request.on('error', fail);
    request.end();
  });
}

function parseJson(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * The API's link, only if it is one this server should fetch, so a bad answer can't point this server at
 * another host on the private network: no credentials; https outside local; on FILE_STORAGE_ORIGINS
 * when that is set, and production fetches nothing without it.
 */
function storageLink(value, config) {
  if (typeof value !== 'string') return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && (url.protocol !== 'http:' || config.environment !== 'local')) return null;
  if (url.username || url.password) return null;
  if (config.fileStorageOrigins.length ? !config.fileStorageOrigins.includes(url.origin) : config.environment === 'production') return null;
  return url;
}

// ---------------------------------------------------------------------------------------------
// POST /webhooks/resend → Company OS /webhooks/messaging/resend (raw body, unchanged)
// ---------------------------------------------------------------------------------------------

async function webhook(req, res, config) {
  if (req.method !== 'POST') return sendError(res, 405, 'method_not_allowed');
  const declared = Number(header(req.headers['content-length']) ?? 0);
  if (declared > config.webhookBodyLimit) return sendError(res, 413, 'payload_too_large');
  const body = await readBody(req, config.webhookBodyLimit, WEBHOOK_READ_MS);
  if (body === 'too_large') return sendError(res, 413, 'payload_too_large');
  if (body === 'too_slow') return sendError(res, 408, 'request_timeout');
  const headers = pick(req.headers, WEBHOOK_HEADERS);
  // Without Svix's three headers the API would refuse it anyway; don't spend the private network on it.
  if (!headers['svix-id'] || !headers['svix-timestamp'] || !headers['svix-signature']) return sendError(res, 400, 'missing_signature');
  headers['content-length'] = String(body.length);
  return forward(res, config, { method: 'POST', path: '/webhooks/messaging/resend', headers, body, limit: config.webhookBodyLimit });
}

/**
 * POST /webhooks/payments/wompi → Company OS /webhooks/payments/wompi. The raw body is what the gateway signed, so it is
 * forwarded as the bytes that arrived, with the content type and the checksum header as they came. Company OS's status and
 * body go back to the gateway (it retries on anything but 200). No session: the signature is the proof, checked there.
 */
async function paymentWebhook(req, res, config) {
  if (req.method !== 'POST') return sendError(res, 405, 'method_not_allowed');
  const limit = Math.min(config.webhookBodyLimit, PAYMENT_WEBHOOK_LIMIT);
  const declared = Number(header(req.headers['content-length']) ?? 0);
  if (declared > limit) return sendError(res, 413, 'payload_too_large');
  const body = await readBody(req, limit, WEBHOOK_READ_MS);
  if (body === 'too_large') return sendError(res, 413, 'payload_too_large');
  if (body === 'too_slow') return sendError(res, 408, 'request_timeout');
  const headers = pick(req.headers, PAYMENT_WEBHOOK_HEADERS);
  headers['content-length'] = String(body.length);
  return forward(res, { ...config, upstreamTimeoutMs: Math.min(config.upstreamTimeoutMs, PAYMENT_WEBHOOK_UPSTREAM_MS) }, { method: 'POST', path: '/webhooks/payments/wompi', headers, body, limit });
}

/** Resend's payloads are small and sent in one go: a body still arriving after this is refused. */
const WEBHOOK_READ_MS = 10_000;

/**
 * The whole body as one Buffer; 'too_large' as soon as it grows past `limit`, 'too_slow' when it hasn't
 * ended within `ms`. Either way reading stops at once (the answer then closes the connection).
 */
function readBody(req, limit, ms) {
  return new Promise((done, fail) => {
    const chunks = [];
    let size = 0;
    const stop = (result) => {
      clearTimeout(timer);
      req.removeAllListeners('data');
      req.pause();
      done(result);
    };
    const timer = setTimeout(() => stop('too_slow'), ms);
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) return stop('too_large');
      chunks.push(chunk);
    });
    req.on('end', () => {
      clearTimeout(timer);
      done(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      fail(err);
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Static files from dist/
// ---------------------------------------------------------------------------------------------

async function serveStatic(req, res, distDir, rawPath, rawQuery, cacheScope) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return sendError(res, 405, 'method_not_allowed');
  }
  let path;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return notFound(res);
  }
  // No dotfiles, except the standard `.well-known/` (domain and app verification files).
  if (path.includes('\0') || path.includes('\\') || path.split('/').some((s) => s.startsWith('.') && s !== '.well-known')) return notFound(res);
  let file = resolve(distDir, '.' + path);
  if (file !== distDir && !file.startsWith(distDir + sep)) return notFound(res);

  let info = await stat(file).catch(() => null);
  if (info?.isDirectory()) {
    if (!rawPath.endsWith('/')) {
      // Relative asset URLs inside /website/index.html only resolve from /website/.
      // One leading slash only: `//website` must not become a protocol-relative link to another host.
      res.writeHead(301, { Location: '/' + rawPath.replace(/^\/+/, '') + '/' + rawQuery });
      return res.end();
    }
    file = resolve(file, 'index.html');
    info = await stat(file).catch(() => null);
  }
  if (!info?.isFile()) return notFound(res);

  const ext = extname(file).toLowerCase();
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': TYPES[ext] ?? 'application/octet-stream',
    ETag: etag,
    'Last-Modified': info.mtime.toUTCString(),
    'Accept-Ranges': 'bytes',
    // Vite's hashed bundles never change under the same name; everything else is revalidated. Behind the test gate
    // `private`: no shared cache may hand it to someone who hasn't passed the gate.
    'Cache-Control': path.startsWith('/assets/') ? `${cacheScope}, max-age=31536000, immutable` : ext === '.html' ? 'no-cache' : `${cacheScope}, max-age=300`,
  };
  if (COMPRESSIBLE.has(ext)) headers.Vary = 'Accept-Encoding';
  // A baseline policy for the pages: no plugins, no <base> hijack, framed only by this origin. Script and connect
  // sources are left open on purpose for now: Clerk's frontend API, its bot check and the storage upload host differ
  // per deployment, and the sign-in tests run against a fake Clerk, so a wrong list would only show up in production.
  if (ext === '.html') headers['Content-Security-Policy'] = HTML_CSP;

  if (header(req.headers['if-none-match']) === etag) {
    res.writeHead(304, headers);
    return res.end();
  }

  const range = header(req.headers.range);
  if (range) {
    const parsed = parseRange(range, info.size);
    if (parsed === 'invalid') {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${info.size}` });
      return res.end();
    }
    if (parsed) {
      const [start, end] = parsed;
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${info.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return pipeFile(createReadStream(file, { start, end }), res);
    }
  }

  const gzip = COMPRESSIBLE.has(ext) && info.size > 1024 && /\bgzip\b/.test(header(req.headers['accept-encoding']) ?? '');
  if (gzip) {
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
    if (req.method === 'HEAD') return res.end();
    return pipeFile(createReadStream(file).pipe(createGzip()), res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': info.size });
  if (req.method === 'HEAD') return res.end();
  return pipeFile(createReadStream(file), res);
}

function pipeFile(stream, res) {
  return new Promise((done) => {
    stream.on('error', () => {
      res.destroy();
      done();
    });
    res.on('close', () => {
      stream.destroy();
      done();
    });
    stream.pipe(res);
  });
}

/** A single `bytes=a-b` / `a-` / `-n` range → [start, end]; null = ignore it (serve the whole file). */
function parseRange(value, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return [start, end];
}

function notFound(res) {
  const body = 'Not found';
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-cache' });
  res.end(body);
}

export function createHoyServer(handler) {
  const server = http.createServer(handler);
  // Railway's edge keeps connections open; stay above its idle timeout so it never reuses a closed one.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  // The whole request (headers and body) must arrive within two minutes, for every route.
  server.requestTimeout = 120_000;
  return server;
}
