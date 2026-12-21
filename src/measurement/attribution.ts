import { adQuery } from './pixelPolicy';
import { storedChoice } from './choice';

/**
 * The optional `measurement` block of the sign-up and the online-checkout requests (Company OS "Ad conversion events").
 * It exists only for a visitor who pressed Allow, and only when Meta's own cookies are present, so the server can match
 * the event. It carries no email, phone, name or record id. Read at the moment of the action, never earlier or cached.
 * It never throws: any failure means no block, and the sign-up or payment goes on without it.
 *
 * Known limits: the question is shown only on the public website pages, so a person who goes straight to sign-up or the
 * app is not asked and sends nothing. A signed-in visitor who presses Allow has no Meta cookie unless one is left from an
 * earlier signed-out visit, so sends nothing (Purchase will be under-reported). The address's ad parameters are normally
 * gone by sign-up and payment (leaving the website replaces the address), so the click survives only in `_fbc`.
 */
export interface Measurement { consent: 'granted'; fbp?: string; fbc?: string; userAgent: string; pageUrl: string }

/** Fixed public paths, one per event: the server keeps the path, and a record id must never be in it. */
export const MEASUREMENT_PATH = { signup: '/registro', checkout: '/pago' } as const;
export type MeasurementEvent = keyof typeof MEASUREMENT_PATH;

/** The cookie's value exactly as stored (case and encoding untouched); undefined when it is absent or empty. */
export function cookieValue(cookie: string, name: string): string | undefined {
  for (const part of cookie.split(';')) {
    const trimmed = part.trim();
    const at = trimmed.indexOf('=');
    if (at > 0 && trimmed.slice(0, at) === name) return trimmed.slice(at + 1) || undefined;
  }
  return undefined;
}

export function measurementFor(event: MeasurementEvent): Measurement | undefined {
  try {
    if (storedChoice() !== 'yes') return undefined;
    const fbp = cookieValue(document.cookie, '_fbp');
    const fbc = cookieValue(document.cookie, '_fbc');
    if (!fbp && !fbc) return undefined;
    // The server accepts 512 characters; a longer one would drop the whole block.
    const userAgent = (typeof navigator === 'undefined' ? '' : navigator.userAgent).slice(0, 512);
    if (!userAgent) return undefined;
    const pageUrl = window.location.origin + MEASUREMENT_PATH[event] + adQuery(window.location.search);
    return { consent: 'granted', ...(fbp ? { fbp } : {}), ...(fbc ? { fbc } : {}), userAgent, pageUrl };
  } catch { return undefined; }
}

/** `body` with the block added when there is one; the same object back when there is not. */
export function withMeasurement<T extends object>(body: T, event: MeasurementEvent, allowed = true): T | (T & { measurement: Measurement }) {
  const measurement = allowed ? measurementFor(event) : undefined;
  return measurement ? { ...body, measurement } : body;
}
