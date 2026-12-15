import assert from 'node:assert/strict';
import { build } from 'esbuild';
const { outputFiles } = await build({
  stdin: { contents: `export { publicBookingClosed, publicSessionUnavailableReason, applyBookingPause } from './src/data/publicBookingCutoff';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const { publicBookingClosed, publicSessionUnavailableReason, applyBookingPause } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
const now = Date.parse('2026-12-01T12:00:00Z');
const row = (starts_at, status = 'scheduled') => ({ session: { status, starts_at, ends_at: new Date(Date.parse(starts_at) + 3600000).toISOString() }, modality: { active: true } });
assert.equal(publicBookingClosed('2026-12-07T04:59:59.999Z'), false, 'December 6 Bogotá remains open');
assert.equal(publicBookingClosed('2026-12-07T05:00:00.000Z'), true, 'first instant December 7 Bogotá closes');
assert.equal(publicBookingClosed('2026-12-08T10:00:00-05:00'), true);
assert.equal(publicBookingClosed('invalid'), false);
assert.equal(publicSessionUnavailableReason(row('2026-12-07T04:59:59.999Z'), now), null);
assert.equal(publicSessionUnavailableReason(row('2026-12-07T05:00:00Z'), now), 'public_booking_closed');
assert.equal(publicSessionUnavailableReason(row('2026-12-08T10:00:00Z', 'cancelled'), now), 'cancelled');
assert.equal(publicSessionUnavailableReason(row('2026-12-08T10:00:00Z', 'completed'), now), 'completed');
assert.equal(publicSessionUnavailableReason(row('2026-12-08T10:00:00Z'), Date.parse('2026-12-09T12:00:00Z')), 'ended');
// The environment's pause (PUBLIC_BOOKING_CLOSED_FROM through /app-config.json): a date moves it, "off" lifts it, junk keeps the default.
applyBookingPause('2026-12-20');
assert.equal(publicBookingClosed('2026-12-19T10:00:00-05:00'), false, 'a later pause date opens the days before it');
assert.equal(publicBookingClosed('2026-12-20T10:00:00-05:00'), true);
applyBookingPause('off');
assert.equal(publicBookingClosed('2027-03-01T10:00:00-05:00'), false, 'off lifts the pause');
assert.equal(publicSessionUnavailableReason(row('2026-12-20T10:00:00Z'), now), null);
for (const junk of [undefined, null, '', 'OFF', '2026-02-30', '2026-13-01', '1', 7, true]) {
  applyBookingPause('off');
  applyBookingPause(junk);
  assert.equal(publicBookingClosed('2026-12-08T10:00:00-05:00'), true, 'invalid or absent falls back to the built-in pause: ' + JSON.stringify(junk));
}
applyBookingPause('2027-12-07');
assert.equal(publicBookingClosed('2026-12-08T10:00:00-05:00'), false, 'a real date is honoured as typed (a year typo opens booking): documented in server/README.md');
applyBookingPause(undefined);
assert.equal(publicBookingClosed('2026-12-08T10:00:00-05:00'), true, 'absent returns to the built-in pause');
console.log('23 public booking cutoff checks passed');
