---
date: 2026-12-18
version: pending
intent: Give Company OS what it needs to send CompleteRegistration, InitiateCheckout and Purchase to Meta from the server (website half).
---

Decision (Anuraag, 17 and 18 Dec): the events are sent by the Company OS backend (ADR 0047). The website only adds an optional `measurement` block `{ consent: "granted", fbp?, fbc?, userAgent, pageUrl }` to the sign-up request and to the online-checkout request, and only for a visitor whose stored choice (`hoy.measurement.ads.v2`) is Allow and who has a `_fbp` or `_fbc` cookie. The choice is read at the moment of the action. The cookies are passed as they are. `pageUrl` is this site's origin, a fixed path (`/registro` for sign-up, `/pago` for checkout, never a record id) and only the ad parameters of the address.

Sign-up: the block is added only when `GET /signup` answers `measurement: true` (an older Company OS refuses an unknown sign-up key with a 400). Both places that post the sign-up read the flag from the config they already hold (the sign-up form and the enrolment step). No flag known means no block. The checkout request carries it whenever present (an older API ignores it). Any failure while building the block gives no block; sign-up and payment go on.

New consent question, asked of everyone again (Anuraag, 18 Dec): the final text also names Meta's cookie identifiers, the browser type, the ad the visitor came from and starting a payment, because both reviews found the first version left them out. the old question only covered measuring visits to public pages, and the server events also send the sign-up or payment, the product or class and the amount (never name, email or phone). So the question text changed and the storage key went from `hoy.measurement.ads.v1` to `v2` (the key's version goes up whenever what the question covers changes). An answer under v1, Allow or Decline, never counts as a choice; every visitor sees the question again, including those who declined. Saving a new choice removes the v1 entry. Until a visitor answers, the browser Pixel stays off and no `measurement` block is sent.

Sign-out: our own sign-out clears before it waits for Clerk (a slow sign-out, a stuck reload or a closed tab leave nothing), and again after. A session that ends on a website page (expiry, or sign-out in another tab) is cleared in a layout effect, and the question's Pixel effect re-reads the stored choice first, so Meta's script does not load on a cleared Allow. A real sign-out (not the stuck-reload) clears a stored Allow, the in-memory choice and the `_fbp`/`_fbc` cookies, so the next person on a shared browser is asked; a stored Decline stays. It never blocks or delays the sign-out. If the Pixel script is already in the document it is told to revoke consent.

Sign-up retry: the sign-up flag is remembered while a form is open, so if the API is rolled back meanwhile its strict body answers 400. When the answer is 400 and the body carried `measurement`, the website posts once more without it and uses that answer (both sign-up places, `postSignupWithFallback`). No other status retries.

Lost Decline: if the choice cannot be written, the stored value is removed and an in-memory Decline wins over a stored Allow; the memory is dropped when another tab writes the choice, so a later Allow there takes effect. The question card now stays inside the screen (safe-area bottom offset, maximum height, scrolls).

Known limits (plainly):
- The question appears only on public website pages. People who go straight to sign-up or the app are not asked and send nothing.
- A signed-in visitor who presses Allow has no Meta cookie unless one is left from an earlier signed-out visit, so sends nothing. Purchase will be under-reported.
- A session that expires while the browser is closed does not clear the Allow; the next person on that browser still has it.
- The address's ad parameters are normally gone by sign-up and payment, because leaving the website replaces the address. The click survives only in `_fbc`.

Unchanged: the browser Pixel's rules (never on app pages or for a signed-in visitor; it still only loads after Allow), ViewContent, the proxy (forwards the body untouched).

Shared: the stored choice and its in-memory fallback moved from `AdMeasurement.tsx` to `src/measurement/choice.ts`, so the question and the events read one definition.

Alternative rejected: reading the choice once at page load (it could be stale by the time the visitor signs up or pays), and copying the key into the new file.

Files: src/measurement/{choice,attribution,measurement.css}, src/auth/localTraces.ts, src/modules/website/strings.ts, src/measurement/AdMeasurement.tsx, src/auth/ProductionSession.tsx, src/auth/CustomerEnrolment.tsx, src/modules/identity/pages.tsx, src/auth/companyOsIdentity.ts, src/modules/customer/booking/onlinePayment.ts, scripts/test-measurement-attribution.mjs, scripts/ci/areas.json, package.json, .github/workflows/{auth-checks,release}.yml.

Not covered: the privacy notice's advertising paragraph (owner's side; see the change request).
