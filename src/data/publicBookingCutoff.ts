import { dateKey } from '../i18n/format';
import { sessionUnavailableReason, type SessionAvailabilityInput } from './sessionAvailability';

/**
 * HOY online booking cutoff. The server (Company OS `public_booking_closed_from`) is authoritative; this only decides what the
 * website shows. The built-in date applies until /app-config.json says otherwise (the web server's PUBLIC_BOOKING_CLOSED_FROM:
 * a date, or `off`), so an environment that sets nothing keeps the pause.
 */
export const DEFAULT_PUBLIC_BOOKING_CLOSED_FROM = '2026-12-07';
/** What /app-config.json may carry: a real calendar date, or the marker for "no pause". */
export const NO_PUBLIC_BOOKING_PAUSE = 'off';

let closedFrom: string | null = DEFAULT_PUBLIC_BOOKING_CLOSED_FROM;

/** A real YYYY-MM-DD (no February 30), or `off`. */
export function validBookingPause(v: unknown): v is string {
  if (v === NO_PUBLIC_BOOKING_PAUSE) return true;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || v.startsWith('0000')) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Called with the published value once /app-config.json is read. Anything invalid or absent leaves the default (closed). */
export function applyBookingPause(v: unknown): void {
  if (!validBookingPause(v)) { closedFrom = DEFAULT_PUBLIC_BOOKING_CLOSED_FROM; return; }
  closedFrom = v === NO_PUBLIC_BOOKING_PAUSE ? null : v;
}

export function publicBookingClosed(startsAt: string): boolean {
  const start = new Date(startsAt);
  return Boolean(closedFrom) && Number.isFinite(start.getTime()) && dateKey(start) >= (closedFrom as string);
}

export function publicSessionUnavailableReason(input: SessionAvailabilityInput, now = Date.now()) {
  return sessionUnavailableReason(input, now) ?? (publicBookingClosed(input.session.starts_at) ? 'public_booking_closed' : null);
}
