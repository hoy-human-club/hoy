---
date: 2026-12-15
version: pending
intent: Let each environment decide the website's online-booking pause, so test can be opened for payment tests while production stays paused.
---

The website carried the online-booking pause date (2026-12-07) in its code, so every class from that day showed "Sin cupos disponibles" whatever Company OS said. The date now comes from the web service's `PUBLIC_BOOKING_CLOSED_FROM` (a real `YYYY-MM-DD`, or `off`), published in `/app-config.json` as `publicBookingClosedFrom`. Unset or invalid keeps the built-in 2026-12-07, so production behaves exactly as before until the operator sets it. Declared `preserve()` in `.railway/railway.ts`. Company OS's `public_booking_closed_from` stays authoritative; to reopen booking change both (go-live: clear the setting on tenant `hoy`, set `off` on the production web service; no website release needed).
