import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useI18n } from '../i18n/I18nProvider';
import { loadAppConfig } from '../auth/appConfig';
import { PRODUCTION_BUILD } from '../config/launch';
import { useSession } from '../auth/sessionContext';
import { Button } from '../components/atom/Button/Button';
import { addressClean, isClassRoute, referrerClean, routeEligible, signedIn } from './pixelPolicy';
import { CHOICE_KEY, forgetMemoryChoice, saveChoice, storedChoice, type Choice } from './choice';
import { appWasOpened, clearPixelCookies, pixelLoaded, trackPage } from './pixel';
import './measurement.css';

const KEY = CHOICE_KEY;
const stored = storedChoice;

// Each website page mounts its own SiteShell, so what is known lives here, not only in the component.
let knownId: string | null = null;

/** The environment's Pixel id from `/app-config.json`; none means the whole feature is off. */
function usePixelId(): string | null {
  const [id, setId] = useState(knownId);
  useEffect(() => {
    if (!PRODUCTION_BUILD) return;
    let live = true;
    loadAppConfig().then((config) => { knownId = config.metaPixelId ?? null; if (live) setId(knownId); }, () => { /* no config, no tracking */ });
    return () => { live = false; };
  }, []);
  return id;
}

/** Counts the times this tab comes back into view: a sign-in may have happened elsewhere meanwhile. */
function useReturns(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const back = () => { if (document.visibilityState === 'visible') setCount((n) => n + 1); };
    const events = ['focus', 'pageshow'] as const;
    for (const name of events) window.addEventListener(name, back);
    document.addEventListener('visibilitychange', back);
    return () => {
      for (const name of events) window.removeEventListener(name, back);
      document.removeEventListener('visibilitychange', back);
    };
  }, []);
  return count;
}

/**
 * Advertising consent and Meta page events for the public website (SiteShell). Nothing loads until the visitor says
 * yes. Renders the footer's preferences button and, until a choice is made, the question.
 */
export function AdMeasurement() {
  const { t } = useI18n();
  const id = usePixelId();
  const { pathname } = useLocation();
  const [choice, setChoice] = useState<Choice>(stored);
  const { status, signedIn: hasSession } = useSession();
  const returns = useReturns();
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    const changed = (e: StorageEvent) => { if (e.key === KEY || e.key === null) { forgetMemoryChoice(); setChoice(stored()); } };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);

  useEffect(() => {
    // The choice may have been cleared (a sign-out) after this render: follow storage first. Setting the state to what
    // storage says ends here, since the next run finds them equal (storage blocked: the in-memory answer is what it says).
    const current = stored();
    if (current !== choice) { setChoice(current); return; }
    if (!id) return;
    // Both Clerk's own state and its cookies: either one saying "signed in" is enough to stay off.
    const open = () => !signedIn(document.cookie);
    const allowed = choice === 'yes' && !appWasOpened() && window.self === window.top && routeEligible(pathname)
      && !hasSession && open();
    // The script is already here and this page, person or choice does not allow it: start again without it.
    if (!allowed) { if (pixelLoaded()) window.location.reload(); return; }
    // Clerk has not answered yet: decide when it has.
    if (status === 'loading') return;
    // A schedule filter or similar on the address: send nothing for it.
    if (!addressClean(window.location.search, window.location.hash) || !referrerClean(document.referrer, window.location.origin)) return;
    trackPage(id, pathname, isClassRoute(pathname), open);
  }, [id, choice, pathname, status, hasSession, returns]);

  if (!id) return null;

  const choose = (next: 'yes' | 'no') => {
    saveChoice(next);
    if (next === 'no') clearPixelCookies();
    setChoice(next);
    setAsking(false);
  };
  const open = asking || choice === null;

  return (
    <>
      <button type="button" className="ad-consent-link xs" onClick={() => setAsking((v) => !v)} aria-expanded={open} data-testid="ad-preferences">
        {t('site.ads.preferences')}
      </button>
      {open && (
        <aside className="ad-consent" aria-label={t('site.ads.preferences')} data-testid="ad-consent">
          <p className="small">{t('site.ads.question')}</p>
          <div className="ad-consent-actions">
            <Button size="sm" onClick={() => choose('yes')} data-testid="ad-allow">{t('site.ads.allow')}</Button>
            <Button size="sm" onClick={() => choose('no')} data-testid="ad-decline">{t('site.ads.decline')}</Button>
          </div>
        </aside>
      )}
    </>
  );
}
