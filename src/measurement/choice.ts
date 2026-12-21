/**
 * The visitor's advertising choice, in one place: the website's question (AdMeasurement.tsx) writes it and the server
 * events (attribution.ts) read it. Pure, no imports. Nothing here loads or sends anything.
 */
export type Choice = 'yes' | 'no' | null;
// The key's version goes up whenever what the question covers changes, so nobody keeps an answer to an older question.
export const CHOICE_KEY = 'hoy.measurement.ads.v2';
// The first question's key. Never read as a choice; only removed when a new choice is saved.
const OLD_CHOICE_KEY = 'hoy.measurement.ads.v1';

// Each website page mounts its own SiteShell, so what was chosen also lives here, for when storage is blocked or a write failed.
// It is kept only then: after a write that worked, storage is the one truth, so an Allow made in another tab takes effect.
let chosen: Choice = null;

/** The stored choice now; a No whose write failed wins over a stored Allow; null when none was made. */
export function storedChoice(): Choice {
  if (chosen === 'no') return 'no';
  try {
    const value = localStorage.getItem(CHOICE_KEY);
    return value === 'yes' || value === 'no' ? value : chosen;
  } catch { return chosen; }
}

export function saveChoice(next: 'yes' | 'no'): void {
  chosen = next;
  try {
    localStorage.setItem(CHOICE_KEY, next);
    chosen = null;   // written: storage is the truth from here on
  } catch {
    // Not written. A stored Allow must not outlive this answer: remove it; the answer is then only in memory (and if removal fails too, the in-memory No wins).
    try { localStorage.removeItem(CHOICE_KEY); } catch { /* the choice lasts until this document goes */ }
  }
  try { localStorage.removeItem(OLD_CHOICE_KEY); } catch { /* storage blocked: nothing to remove */ }
}

/** Another tab wrote the choice (storage event): what this document remembers in memory no longer counts. */
export function forgetMemoryChoice(): void { chosen = null; }

/**
 * Real sign-out on a shared browser: the next person is asked. Clears a stored Allow and the in-memory one; a stored No
 * stays. Never throws.
 */
export function clearAllowOnSignOut(): void {
  if (chosen === 'yes') chosen = null;
  try { if (localStorage.getItem(CHOICE_KEY) === 'yes') localStorage.removeItem(CHOICE_KEY); } catch { /* storage blocked */ }
}
