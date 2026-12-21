# HOY Wompi sandbox run: operator runbook

For the isolated sandbox service built from PR #177 (see `docs/wompi-sandbox-pilot.md` and
`scripts/wompi-sandbox/hosting/README.md`). It tells the person running it how to deploy, how to run one approved and
one declined payment, and what to do when something goes wrong. Nothing here touches HOY production, real users,
bookings, email or finance.

## Before you start

1. **Build from the reviewed commit only.** Check out the exact tip of #177's branch and run
   `node scripts/wompi-sandbox/hosting/bundle.mjs "$(git rev-parse HEAD)" <new-empty-directory>`.
   Do not build from #178: it changes a packaged file, so the build would not be the code that was reviewed.
2. **Collect what the service needs** and enter every secret directly on the service, never in chat, a ticket, a
   shell history or a screenshot:
   - three Wompi sandbox keys: `WOMPI_SANDBOX_PUBLIC_KEY` (`pub_test_…`), `WOMPI_SANDBOX_PRIVATE_KEY` (`prv_test_…`),
     `WOMPI_SANDBOX_INTEGRITY_SECRET` (`test_integrity_…`). Live keys make the service refuse to start;
   - four different secrets of 43 to 128 characters (letters, digits, `_` and `-`): `TEST_GATE_PASSPHRASE`,
     `COOKIE_SIGNING_SECRET`, `WOMPI_TEST_OPERATOR_APPROVED`, `WOMPI_TEST_OPERATOR_DECLINED`. Two equal values are refused;
   - `RAILWAY_PUBLIC_DOMAIN` (the generated `….up.railway.app` domain) and `APP_URL` = `https://` + that domain;
   - `WOMPI_TEST_CLOSE_AT`: an ISO time **at most one hour ahead**. The service stops itself then.
3. **Wompi sandbox merchant settings:** the events (callback) URL must be empty or point at nothing of ours. This
   pilot needs no callback: it asks Wompi for each result itself.
4. **Service shape (Railway):** one replica, restart policy **Never**, no volume, no branch-triggered deploys, and
   not in HOY's main project. With "Always" the service restarts after its deadline and loops. Confirm there are no
   shared or reference variables from another service.

## Deploy

The workflow only builds the package; it does not deploy. Upload the artifact directory to the sandbox service
(for example `railway up` from the artifact directory, with that service selected), then check
`https://<domain>/health` reports the commit you built from. If it does not, stop and redeploy.

## Run (about 20 minutes; two clean runs are better than one rushed one)

Unlock the gate in a browser at the service address with `TEST_GATE_PASSPHRASE`; the cookie it sets is needed on
every call below. Call each endpoint with that cookie, the header `Origin: <APP_URL>` and
`Authorization: Bearer <operator secret>`.

1. **Approved case.** `POST /api/test/wompi/start` with body `{}` and the **approved** operator secret. The answer is a
   Wompi checkout link for 55,000 COP, valid 15 minutes, never beyond the close time. Open it, confirm the page says
   **MODO DE PRUEBAS**, pay with the official Wompi sandbox approved test card. No new link starts in the last 15
   minutes before the close time.
2. **Get the transaction id.** The service has no callback, so copy it by hand: from the Wompi result page, or from
   the transaction list in the Wompi sandbox dashboard.
3. **Record the result.** `POST /api/test/wompi/result` with body `{"id":"<transaction id>"}` and the same operator
   secret. The service asks Wompi for that transaction and accepts it only if id, reference, amount (5,500,000
   cents) and currency match. Answers: `APPROVED`, `DECLINED`, `VOIDED`, `ERROR` close the order; `PENDING` does not,
   so wait a few seconds and call again. Repeating a call on a closed order answers from memory without asking Wompi.
4. **Declined case.** Repeat steps 1 to 3 with the **declined** operator secret and the official sandbox declined
   test card. Each operator has its own order; one cannot read the other's.
5. **Check the refusals** (each should fail): `start` without the cookie, `start` with the wrong `Origin`, any call
   without an operator secret, any other path on the service.

Do not write card or payer details into logs, tickets or chat.

## When something goes wrong

Each operator can hold one order. State is in memory only.

| What happened | What it means | What to do |
|---|---|---|
| Mistaken decline, or any closed result (`DECLINED`, `VOIDED`, `ERROR`) | That operator's order is closed and cannot be reopened: `start` answers `409 test_order_already_closed` | Restart the service: this wipes the orders, so both cases must be run again. Set a new `WOMPI_TEST_CLOSE_AT` (at most one hour ahead) before restarting. Plan two clean runs in the hour |
| The 15-minute link expired before paying | `start` for that operator answers `503 sandbox_unavailable` and the link is dead | Restart as above |
| Close time reached | Every call answers 404 and the service stops itself | Restart with a new close time |
| `/result` answers `409 different_transaction` | The order already closed with another transaction id | Use the id that was recorded first, or restart as above |
| `/result` answers `404 test_order_not_found` | No `start` was done by this operator | Run `start` first |
| `/result` answers `409 check_in_progress` | Another check for this order is still running | Wait a few seconds, call again |
| `/result` answers `503 sandbox_unavailable` | Wompi did not answer, the keys are wrong, or the transaction does not match this order | Check the keys and that the transaction was made from this order's link, then call again |
| Service will not start (`HOY_WOMPI_SANDBOX_CONFIG_REJECTED` in the log) | A value is missing, a key is not a sandbox key, two secrets are equal, or the close time is past or over an hour ahead | Fix the variable and redeploy |

## After the run

Remove the service's public domain and stop the deployment. Delete the sandbox keys and secrets from the service.
Record what was observed (statuses and amounts only) in the PR. No live charge, no HOY production change and no
Meta Purchase wiring is authorised by this run.
