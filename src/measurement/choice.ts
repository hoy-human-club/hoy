/**
 * The visitor's advertising choice, in one place: the website's question (AdMeasurement.tsx) writes it and the server
 * events (attribution.ts) read it. Pure, no imports. Nothing here loads or sends anything.
 */
export type Choice = 'yes' | 'no' | null;
// The key's version goes up whenever what the question covers changes, so nobody keeps an answer to an older question.
export const CHOICE_KEY = 'hoy.measurement.ads.v2';
// The first question's key. Never read as a choice; only removed when a new choice is saved.
const OLD_CHOICE_KEY = 'hoy.measurement.ads.v1';

// Each website page mounts its own SiteShell, so what was chosen also lives here, for when storage is blocked.
let chosen: Choice = null;

/** The stored choice now; the one made in this document when storage throws; null when none was made. */
export function storedChoice(): Choice {
  try {
    const value = localStorage.getItem(CHOICE_KEY);
    return value === 'yes' || value === 'no' ? value : null;
  } catch { return chosen; }
}

export function saveChoice(next: 'yes' | 'no'): void {
  chosen = next;
  try { localStorage.setItem(CHOICE_KEY, next); } catch { /* the choice lasts until this document goes */ }
  try { localStorage.removeItem(OLD_CHOICE_KEY); } catch { /* storage blocked: nothing to remove */ }
}
