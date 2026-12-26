# Tomato Live • Orders and dispatch

NestJS API with PostgreSQL. Postgres.js serves runtime queries; Prisma manages schema migrations and database audits. Node 24 and Docker Compose required.
The API and an asynchronous dispatch worker run in one NestJS process. PostgreSQL stores orders, queue entries and reservations. Redis 7 stores live locations.

**[Evaluation checklist and evidence](EVALUATION.md)** · [Live Swagger](https://tomato-live-api-whcb.onrender.com/docs) · [Two-order demo](https://tomato-live-api-whcb.onrender.com/store/lab.html)

## Shared route release

Verified [97b0c25](https://github.com/venuyelumala-dev/tomato-live/commit/97b0c25ff528a3b4da109fbf3be220e11d7b7358) on December 26, 2026. The repository simulator and HTTP client were unchanged. The original 120-second assignment window, 100 riders, 300 paid orders, 20 restaurants, two slots per rider and five-second location cadence were the same in both runs. The [readiness check](evidence/paired-preflight.json) ran separately.

| Measurement | [Render Free from Virginia](evidence/paired-hosted.json) | [Local with SQL audit](evidence/paired-local.json) |
| --- | ---: | ---: |
| Assigned by cutoff | 300/300 | 300/300 |
| Last acceptance | 115.333 s | 113.844 s |
| READY request to acceptance p95 | 2.401 s | 2.028 s |
| Scheduled pings | 2,400/2,400 | 2,400/2,400 |
| Location p50 / offer poll p50 | 88 ms / 88 ms | 3 ms / 2 ms |
| Duplicate accepts / over capacity / request errors | 0 / 0 / 0 | 0 / 0 / 0 |
| Peak per rider | 2 | 2 |
| Delivered at cutoff | 281 | 281 |
| Deliveries verified after drain | 300 | 300 |
| Extra drain time | 12.999 s | 12.838 s |

The hosted run used public HTTPS from a temporary Virginia client to the awake service in Oregon. Only the local audit queried PostgreSQL directly. No queue jobs, unreleased slots or mismatched assignments remained for the audited orders. Results describe these runs. The organizer's own simulator and a day-long endurance test remain independent checks.

The separate [live paired pickup](evidence/paired-route.json) recorded two SURGE offers to the closest rider in 207 and 208 ms. Both deliveries completed. The second customer's ETA fell from 557 to 344 to 60 to 0 seconds. The example saved an estimated 1,001 m of outbound travel. The [hosted smoke check](evidence/paired-smoke.json) verified signed payments, SSE, ownership, Gemini tool selection and rate limiting. The [two-worker regression suite](evidence/paired-regression.txt) passed all 18 tests.

The [expiry check](evidence/paired-expiry.json) observed a replacement offer after 30.632 seconds and HTTP 409 on late acceptance. The [support check](evidence/paired-support.json) verified both questions through Gemini 3.1 Flash Lite, including a missing rider fix after 61.510 seconds. Gemma availability was not established by that result.

## Try a shared delivery

Open the [Dispatch lab](https://tomato-live-api-whcb.onrender.com/store/lab.html) and choose **Run live demo**. Two paid demo orders go through the real queue and webhook. Watch one rider accept both offers and make a shared pickup. The second customer's stream supplies the ETA. The drawing compresses travel into two five-second legs. The final confirmation requires both order reads to show DELIVERED and the rider's active stop list to be empty.

Run the same journey from Node 24 with `SIM_BASE_URL=https://tomato-live-api-whcb.onrender.com node scripts/verify-route.mjs route.json`. The report contains route measurements, receipts and tracking events. It omits tokens, payment tickets and coordinates. This is an opt-in demonstration, separate from the evaluation workload.

### What the worker decided

`GET /api/orders/{id}/dispatch` returns an authenticated order participant's dispatch receipt. Each attempt records the queue's creation time indirectly through `wait_ms` (READY to offer), response time in `response_ms`, timestamps, outcome, and the selected rider's rank among all online riders in range at search time. Rank 1 is closest. A higher number can reflect capacity, an earlier timeout or another concurrent reservation. No other rider's location is disclosed. Historical measurements from before this migration are null.

The worker compares open queue jobs per kitchen, including unanswered offers, with online riders in the radius. If demand exceeds that headcount, the receipt shows `SURGE`. Within a page of 64 due jobs, higher ratios get earlier claims on overlapping rider pools. Jobs at least five seconds old take precedence in due order. A surge search with online riders but no eligible slot retries in 500 ms. Empty searches still retry after one second. Four claims can overlap. This is a scheduling preference. Every claim uses the same distance ranking, cooldown, SQL locks and capacity checks. Prices never change.

### Shared pickup contract

1. Accept both offers using the original rider API. The standard single-order flow continues to work.
2. As that rider, call `GET /api/riders/{id}/route`. It returns active stops and the highest-saving compatible `proposal` or null. Both orders must be paid, READY, assigned to this rider and from one kitchen.
3. POST `{"order_ids":["<uuid>","<uuid>"]}` to `/api/riders/{id}/route/pickup`. The server locks both rows in ID order, rechecks ownership, status, rider freshness and route eligibility, then advances both to PICKED_UP in one transaction. The response lists the planned order of stops. A conflicting pickup returns 409.
4. Deliver in that sequence using each order's original status endpoint. Delivering stop 2 first returns 409. Each completed order releases its own slot once.

The planner compares two separate outbound Haversine distances with kitchen → closer drop → farther drop. It requires at least 100 m of estimated saving with at most 400 m of extra distance for stop 2. It assumes no return trip. These figures estimate distance without traffic or street routing. Until the first delivery is complete, the second ETA includes the intermediate leg and 60 seconds for handoff. The stream includes `route_stop` and `stops_before` without the other order's ID or destination. On position expiry an open stream sends a location event with null position and ETA. A new ping resumes tracking.

Support has a Redis limit of 10 requests per authenticated actor per minute with HTTP 429 and `Retry-After`. Ops and support share one delay classifier. See [the admin explainer](#ops-dispatch-explainer).


## Storefront walkthrough

Open the [demo storefront](https://tomato-live-api-whcb.onrender.com/) or visit `/` on the local server. Browse the sample menu, pick an area, add a dish and place the demo order. Choose **Run delivery demo** for automatic progression, or use the restaurant and rider buttons one step at a time. Ask support questions during delivery. Closing the tracking dialog pauses the walkthrough. Reopen it from **My orders** to continue.

This is a single-browser demonstration. Menu items, prices, ratings and area names are sample content. The browser keeps the cart, line items, order references and demo credentials in session storage. Favorites persist locally. Orders, payments, dispatch, tracking and support use the server. Rider movement follows a simulated route with real API pings. The strip shows progress along that route, not a street map.

Checkout requires `EVAL_ENABLED=true`. Each demo session creates synthetic actors in a separate randomized area. The payment simulator accepts only its own customer and restaurant pair and submits the stored total to the existing signed webhook over loopback. No real payments are taken. Never enable the evaluation fixture issuer on a production commerce service.

Assets are served locally. Food photos come from Unsplash. Plus Jakarta Sans and Lucide icons include their licenses under `public/`.

## Before a live demo

Run `node scripts/preflight.mjs` just before the demo. It targets the public Render service by default. Set `SIM_BASE_URL` to check another environment. The command waits up to 90 seconds for the database and Redis health check, then verifies Swagger and ten documented API operations. It exits with an error on failure. It creates no orders and requires no secrets. See the [warm service check](evidence/preflight.json). A simulated initial 503 also recovered on the second attempt.

Render Free can sleep between visits. Run the check separately from the official test. It cannot prevent an idle service from sleeping again, and it leaves the evaluation clock and workload unchanged.

For a key exposed outside secret storage, create a replacement in Google AI Studio and update `GEMINI_API_KEY` in the Render service environment. After the new deployment is live, verify both questions with `scripts/verify-support.mjs` and revoke the old key in AI Studio. Keep secret values out of chat and Git.

## Local setup

```bash
docker compose up -d
cp .env.example .env
# Set JWT_SECRET to the output of openssl rand -hex 32
# Set WEBHOOK_SECRET to the evaluation secret from the brief
# Set EVAL_ENABLED=true for local tests
npm ci
npm run migrate
npm run build
npm start
```

Open http://localhost:3000/docs or fetch /docs-json. GET /health checks both databases.
Run npm test in a second terminal against the running local server and a disposable database.
Use the default 5 km radius for tests. The suite creates fixtures, changes an offer deadline and leaves records including READY jobs. Use separate test and evaluation databases and Redis instances.

## Try the flow in Swagger

1. POST /api/eval/actors with
   `{"riders":1,"customers":1,"restaurants":1,"rider_capacity":2,"near":{"lat":17,"lng":78}}`.
   Actors start at the supplied point. Paste a returned JWT into Authorize. Tokens expire after 24 hours.
2. As customer POST /api/orders with header Idempotency-Key set to a unique string and
   `{"restaurant_id":"<restaurant UUID>","total":500,"delivery":{"lat":17.01,"lng":78.01}}`.
   Total is a positive integer in minor units supplied by the mock checkout. The same customer and key return the same order with its current status. Different data yields 409.
3. POST /api/payments/webhook with
   `{"id":"evt-1","type":"payment.succeeded","data":{"order_id":"<order UUID>","amount":500}}`.
   X-Signature must be `t=<unix seconds>,v1=<hex HMAC-SHA256 of timestamp + "." + exact JSON bytes>`.
   See `test/util/http.mjs` for a working signer. The clock tolerance is 300 seconds. Duplicate events or amounts that differ from total return 409. Payment sets paid_at and leaves the order PLACED.
4. As the owning restaurant POST /api/orders/{id}/status with `{"status":"ACCEPTED"}` then `{"status":"READY"}`. Only a paid PLACED order can be accepted. READY writes one DispatchJob atomically. The worker will now look for a rider.
5. With the rider's JWT, POST /api/riders/{id}/location with `{"lat":17.001,"lng":78.002}` every five seconds. Use the rider ID in the URL. Riders must send a first ping to go online. Redis GEO supports latitudes from −85.05112878 to 85.05112878 degrees.
6. GET /api/riders/{id}/offers returns `{"offers":[{"offer_id":"…","order_id":"…"}]}`. Poll until an offer arrives. POST /api/riders/{id}/offers/{offerId}/accept with no body within 30 seconds. Successful acceptance returns HTTP 200 and the order, rider and offer IDs. Repeated or late acceptance returns 409. Another rider cannot view or accept this offer.
7. GET /api/orders/{id} now includes the assigned `rider_id`. The order stays READY until the assigned rider posts `{"status":"PICKED_UP"}`, then `{"status":"DELIVERED"}` to /api/orders/{id}/status.
8. GET /api/orders/{id} allows the participants and admins. Customers and restaurants can cancel their own PLACED or ACCEPTED orders. Admins can cancel either state globally. Refunds are outside the mock provider flow. Use `node --env-file=.env scripts/admin.cjs` from a trusted terminal for a one-hour admin token. Keep tokens private.

Errors use `{"error":{"code":"CONFLICT","message":"Payment required"}}`.

## Dispatch guarantees

- **Queue and recovery.** The READY transaction inserts a unique PostgreSQL queue row for that order. HTTP never selects a rider. Each app instance polls every 200 ms when idle and runs up to four parallel claims under load. `FOR UPDATE SKIP LOCKED` lets multiple workers share the queue. A crash rolls back an unfinished claim. A committed offer leaves the job scheduled for its deadline.
- **Location freshness.** A ping updates a Redis GEO member and a 60-second position key atomically. No location history is written to PostgreSQL. The rider guard checks the JWT, role and rider ID. The worker verifies the persisted role before reserving a slot. A radius search around the restaurant filters expired keys immediately, even before a periodic sweep removes stale GEO members. Set `DISPATCH_RADIUS_KM` to change the default 5 km radius.
- **Capacity.** The worker checks candidates in distance order, locking an eligible rider row and incrementing `Actor.used` in the same transaction as the offer. This counter includes both pending reservations and active deliveries. A PostgreSQL check bounds it by capacity. A partial unique index allows at most one pending or accepted offer per order.
- **Acceptance and expiry.** Both paths lock the same job first. Acceptance requires an online rider, an unexpired PENDING offer according to the database clock, and a READY order without a rider. It consumes the job and keeps the slot. Only the first successful delivery transition releases it. Expiration releases the slot and leaves the job due for another search. Untried riders come first. Each timed-out rider has a 30-second cooldown for that order before a new offer can be issued. Empty searches retry after one second.

## Dispatch integration tests

With the API running, `npm test` runs the Day 1 contract, location validation, parallel acceptance and delivery, and a wall-clock check of the 30-second offer and 60-second location windows. Allow at least a minute. To exercise multiple workers, start a second instance with `PORT=3012 npm start` against the same test stores and leave the test terminal on the original port.

`npm run test:burst` is an optional dispatch stress check. It directly seeds 300 READY orders and queue rows as one burst, observes pending offers in PostgreSQL and drives 100 riders via authenticated HTTP. Each rider has two slots. The first 100 deliveries are completed to free capacity for the remaining orders. The check verifies one accepted offer per order, matching assignments, capacity counters and no remaining jobs for those orders. Checkout and live movement are outside this test.

## Deployment

Build with docker build -t tomato-live . and supply DATABASE_URL, REDIS_URL, JWT_SECRET, WEBHOOK_SECRET, PORT and EVAL_ENABLED at runtime. The image runs migrations before startup. Use isolated evaluation infrastructure with the brief's test secret and enabled actor creation. Disable evaluation and replace test secrets for any other deployment. Never expose the local Compose database credentials publicly.

For Render, `render.yaml` provisions one free Docker web service, a private free Key Value instance for Redis GEO and Pub/Sub, and a free PostgreSQL database. This stack is for a functional demo. Free web services can sleep when idle, and the local 300-order performance result is not a hosted capacity guarantee. Render generates `JWT_SECRET`; set `WEBHOOK_SECRET` to the test value from the evaluation brief and `GEMINI_API_KEY` as your private key in the initial Blueprint form. `EVAL_ENABLED` is `true` so the officials can create actors. Without a Gemini key, grounded deterministic support remains active. After deployment, verify `/health` and `/docs`. For a remote evaluation run, set `SIM_BASE_URL=https://<your-api>.onrender.com` and `WEBHOOK_SECRET` to the same test secret, then run `npm run simulate -- --riders 100 --orders 300 --duration 120 --out hosted-evaluation.json`. The local SQL audit cannot access Render's private database; the simulation's HTTP outcomes remain available.

## Evaluation workload

Run `npm run test:eval` against an isolated stack with `EVAL_ENABLED=true` and the test webhook secret. Set `PORT`, `DATABASE_URL` and `REDIS_URL` for the target. The script creates 20 restaurants, 300 customers and 100 riders through `/api/eval/actors`. It sends five-second location pings and polls offers every two seconds. It creates and pays 300 orders through HTTP, advances each to READY and accepts offers through the rider API over 120 seconds. It completes trips to release capacity. `--audit-db` reconciles accepted offers, assignments, capacity and queue entries after the run. Run `npm run simulate -- --orders 300 --riders 100 --duration 120 --audit-db --out evaluation-run.json` to save detailed timings. The optional SQL audit requires access to the same test database.

A local run on 2026-12-24 used the isolated `tomato_check` database and Redis database 10 on a container limited to two CPU cores. It had 300 of 300 orders accepted by 115.3 seconds, zero duplicate assignments, zero capacity violations, zero request failures and 300 verified deliveries after a 12.8-second drain. READY request to offer discovery had p50 1.30 seconds and p95 2.16 seconds. The result is in `evaluation-run.json`. This is one local run, not a hosted evaluation result. The previous 42.9-second result used direct database seeding, so use this full API run for the walkthrough.

The run deliberately begins its last order wave before the two-minute mark. All 300 orders are READY and accepted within the window. The timer measures offer discovery and acceptance separately. Each order has one accepted offer, confirmed from PostgreSQL after completion.

## Day 3 tracking and support

`GET /api/orders/{id}/track` is an authenticated customer SSE stream. Send `Authorization: Bearer <customer JWT>`, accept `text/event-stream`, and reconnect to obtain a new `snapshot`. The stream sends `snapshot`, `status`, and `location` events. Each contains the current order status and an `eta_seconds` value where one can be calculated. Redis Pub/Sub carries events across app instances. Heartbeats are sent every 15 seconds. The rider sends location pings through the existing API. A completed order has ETA 0. Other missing location data produces `null`.

The ETA uses Haversine distance, a 1.3 road multiplier, 22 km/h average speed, and a 3-minute pickup allowance before pickup. It is an estimate without live traffic information. `POST /api/support/ask` takes `{"order_id":"<UUID>","question":"where is my order?"}` or `{"order_id":"<UUID>","question":"why is it late?"}`. The caller must own the order or be an admin. The response includes `provider_tools` (allowlisted tool names requested by the model), `answer_source` (`gemini_tools` for successful provider tool use or `verified_fallback` for a local answer), `answer`, `order_status`, `eta_seconds`, and `delay_reason`. Support reads order status, rider location, and ETA through restricted backend tools. It classifies rider assignment delay after five minutes and general delivery delay after 45 minutes. Without supporting evidence, the reason is `UNKNOWN`.

### Gemini availability

Set `GEMINI_API_KEY` in the service secret store. The same key is used for both models. Never put the key in the repository or a request to the Tomato API. The endpoint checks ownership before provider access. The provider has a shared eight-second deadline.

1. The primary model defaults to `gemma-4-31b-it` (`GEMINI_MODEL`). It requests tools and selects wording from verified order facts. A 429 or 503 may be retried once within the primary budget. Only an exact match to the server’s allowed wording is accepted.
2. With failover enabled, the primary gets up to 2.8 seconds. On failure the API tries `gemini-3.1-flash-lite` (`GEMINI_FALLBACK_MODEL`) through Gemini’s native function-calling API. Further questions skip the unavailable primary for 60 seconds per server process. The backup receives the approved question and tool declarations. Its per-question allowlist requires `get_order_status` for location and `get_delay_reason` for lateness. It cannot choose an order ID. The server validates the requested tool, checks access again, and renders its result from fresh order data. Set `GEMINI_FALLBACK_MODEL=off` to use only the primary with the full eight seconds.
3. Without a key, or if neither model supplies a valid response, the API returns a deterministic answer from the same order tools. No model gets credit for this answer.

| `answer_source` | `answer_mode` | Meaning |
| --- | --- | --- |
| `gemini_tools` | `verified_text` | The primary picked a verified answer after using tools. |
| `gemini_tools` | `tool_result` | Gemini selected a tool and the server formatted its result. |
| `verified_fallback` | `deterministic` | The backend answered directly and `provider_model` is null. |

`provider_model` identifies the model used for a verified answer. `provider_tools` lists validated tool requests. Check `answer_source` too, since a model may call tools and then fail to produce safe text.

Day 3 review fixed two edge cases. Completed orders are classified against the 45-minute target instead of automatically marked on time. The SSE gateway buffers live events while obtaining the initial snapshot, then sends that snapshot followed by the buffered events. `test/support-classifier.mjs` and `test/day3.mjs` verify these behaviours.


## Performance changes and verification

A single Redis Lua call updates GEO, refreshes the 60-second position TTL and publishes the movement. The ping handler makes no PostgreSQL calls. Each SSE gateway routes movement to local subscribers for the assigned rider. It checks the order is still active before forwarding a position, and serializes events per connection. Status changes publish the order state, rider ID and route metadata. Only connected streams prepare event snapshots. A delivered order no longer includes the rider’s position.

The worker keeps the same eight-connection PostgreSQL pool, four concurrent claims, row locks, 30-second deadline and atomic capacity reservations. JSON responses expose `Server-Timing` for app processing time. An atomic Redis counter limits `POST /api/support/ask` to ten validated requests per authenticated actor in a 60-second window, including attempts to read someone else's order. Further calls return HTTP 429 with `Retry-After`.

Run `SIM_BASE_URL=https://tomato-live-api-whcb.onrender.com node --env-file=.env scripts/smoke.mjs` with the test webhook secret. This creates synthetic actors and one order, checks auth, payments, assignment and tracking, and exercises both support questions and throttling. Use an isolated demo environment with the evaluation hook enabled. Never enable the fixture issuer or use the shared test webhook secret for real orders.

## Evaluation results on 2026-12-26

[Render API](https://tomato-live-api-whcb.onrender.com/health) · [Swagger](https://tomato-live-api-whcb.onrender.com/docs) · [OpenAPI](https://tomato-live-api-whcb.onrender.com/docs-json)

**Earlier API verification from Virginia.** The [full run on 2a37627](evidence/hosted-virginia.json) tested the deployed Gemini failover build from a temporary Vercel Hobby client in Washington, D.C. region (iad1, Northern Virginia) over public HTTPS to Oregon. The simulator and HTTP client matched the original checksums. The service was awake. At the unchanged 120-second cutoff all 300 orders had been assigned, 281 were delivered and all 2,400 scheduled pings were recorded. Last acceptance was at 115.498 seconds. After a 12.991-second drain, all 300 deliveries were verified. Duplicate accepts, capacity violations and request errors were all zero. Peak load was two orders per rider. Location and polling medians were both 89 ms. READY request to acceptance p95 was 2.455 seconds. These are API observations without hosted SQL access.

The earlier performance comparison used [81e0729](https://github.com/venuyelumala-dev/tomato-live/commit/81e07297a8e1684f9c94ae6c6324b2c0c14b4729). It adds an eight-second Gemini deadline to the [59dc0be](https://github.com/venuyelumala-dev/tomato-live/commit/59dc0bef77885cc7fc43b3aef3e7c1f7598fbd56) tracking changes. Render deployed both revisions on the existing free Oregon service.

All runs used the repository simulator with 100 riders, capacity two, 20 restaurants and 300 paid orders. Pings were scheduled every five seconds and polls every two seconds. The final wave began at 112.8 seconds. The assignment cutoff stayed at 120 seconds. The simulator allows riders to finish accepted trips after the cutoff, without further polling. Follow the column links for the original JSON with per-order timings.

| Metric | [Local 81e0729](evidence/local-final.json) | [Render 81e0729](evidence/hosted-final.json) | [Local 59dc0be](evidence/local.json) | [Render 59dc0be](evidence/hosted.json) |
| --- | ---: | ---: | ---: | ---: |
| Simulator result | PASS | PASS | PASS | PASS |
| Assigned by 120 s | 300 | 300 | 300 | 300 |
| Last acceptance | 115.935 s | 115.323 s | 115.381 s | 115.347 s |
| Delivered by 120 s | 275 | 282 | 279 | 274 |
| Verified after drain | 300 | 300 | 300 | 300 |
| Drain | 14.112 s | 12.872 s | 12.833 s | 12.871 s |
| In-window pings | 2400 | 2400 | 2400 | 2400 |
| Location / poll p50 (ms) | 62 / 66 | 30 / 30 | 20 / 18 | 31 / 30 |
| Location / poll p95 (ms) | 345 / 437 | 126 / 158 | 137 / 159 | 248 / 276 |
| READY request to acceptance p50 / p95 (ms) | 2185 / 3981 | 1516 / 2311 | 1499 / 2589 | 1425 / 2321 |
| Duplicate accepts / capacity violations / errors | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |
| Peak active orders per rider | 2 | 2 | 2 | 2 |

The local SQL audit reconciled all 300 orders, with no pending or expired offers, unreleased capacity or outstanding jobs. The [first local run](evidence/local-concurrent.json) overlapped the regression suite on the same two CPUs and failed the cadence gate with 2,399 pings despite 300 assignments and a clean SQL audit. The isolated repeat passed. The final build also passed using a fresh grid at 19.1, 79.45. The [dispatch burst](evidence/burst.txt) seeds READY orders directly and is a separate stress test.

The earlier free Vercel Hobby sandbox in Oregon used Node 24 and the public Render HTTPS endpoint. It ran the unchanged [simulator](scripts/simulate.mjs) and [HTTP client](scripts/simulation/http.mjs), checksum-verified against 1602fbe. No private database access was used for the hosted test. Safety was observed through the API and final order reads. The [earlier hosted result](hosted-evaluation-final.json) was 280 on time, 293 verified and 819 pings. Both code and client location changed. In a [separate health probe](evidence/probe.json) of 120 requests with concurrency 24, the workspace proxy reached 33 requests/s and the Oregon client reached 191 requests/s. Median app time was close to 1 ms on both. The timings depend on network path and free-tier load. The service was awake during testing. The event organizers' independent test is still pending.

To reproduce, set `SIM_BASE_URL` and the event test `WEBHOOK_SECRET` outside source control. Choose a grid away from previous active riders and queued orders. For a local run unset `SIM_BASE_URL`, point the client at the correct isolated database and port, and append `--audit-db` to the simulator command.

```bash
npm run simulate -- --orders 300 --riders 100 --duration 120 --origin-lat 19.1 --origin-lng 79.45 --out hosted-repeat.json
node --env-file=.env evidence/check-expiry.mjs
node evidence/probe.mjs
```

[All 11 final tests passed](evidence/regression-final.txt) after the [first 10-test suite](evidence/regression.txt), including simultaneous accepts, delivery races and admin access. [Hosted smoke checks](evidence/smoke-final.json) and the [initial run](evidence/smoke.json) cover the docs, authorization, payment gate, forged, stale and replayed signatures, nearest assignment, duplicate acceptance, SSE movement (450 → 60 → 0 seconds), support and throttling. The [hosted expiry check](evidence/expiry.json) observed the replacement after 30.768 seconds, HTTP 409 on late acceptance, and assignment only to the refreshed rider after the nearer riders were silent for 61.729 seconds.

### Live support verification

The [first failover attempt](evidence/support-live-first.json) used Gemini for the status question and the deterministic fallback for the delay question. A [second order](evidence/support-states-first.json) showed the same pattern. Commit [2a37627](https://github.com/venuyelumala-dev/tomato-live/commit/2a376277a3f35c93bf11c082c869f4733c1813f9) restricted the allowed tool per question. In the [repeat check](evidence/support-states.json), Gemini 3.1 Flash-Lite called both tools successfully and the API returned the actual PLACED and CANCELLED states. [All 14 regression tests](evidence/support-regression.txt) passed.

The [live rider check](evidence/support-live.json) on the same release verified a 474-second ETA while the rider was online and `RIDER_OFFLINE` with a null ETA after 61.504 seconds of silence. A different customer received HTTP 403. Gemini 3.1 Flash-Lite supplied both tool calls. The server generated the wording from the returned order data. The primary Gemma model remained intermittent, so these results verify the backup path.

In the [initial support check](evidence/ai-live.json) and [repeat](evidence/ai-recheck.json), a stalled provider delayed responses by up to 45.493 seconds. Commit `81e0729` added a single eight-second provider deadline. [Final smoke](evidence/smoke-final.json) and [additional support checks](evidence/ai-final.json) verified answers for DELIVERED, PLACED and CANCELLED, with ON_TIME or UNKNOWN based on the order facts. The fallback answers used the backend support tools and did not attribute a delay without evidence.

Before failover, the [sanitized Render logs](evidence/deployment.json) show one HTTP 503 and three timeouts. Both questions returned `answer_source=verified_fallback` with an empty `provider_tools` array in these checks. Mock tests exercised successful model tool calls, retries and rejection of invented answers. To verify recovery on an evaluation deployment, run the following with the test webhook secret configured. The script creates one order, exercises both questions, waits for actual rider expiry, then refreshes the rider and completes the trip. It fails if either response uses the deterministic fallback.

```bash
SIM_BASE_URL=https://tomato-live-api-whcb.onrender.com node --env-file=.env scripts/verify-support.mjs support-check.json
```

## Ops Dispatch Explainer

`GET /api/ops/orders/{id}/dispatch-explain` requires an admin JWT. It diagnoses
waiting orders using current queue, offer, location and capacity records. The response
includes `reason`, `delay_reason`, `suggested_action`, queue due time, nearby online rider counts,
remaining offer seconds and offer history. Reasons distinguish unavailable riders,
full capacity, a pending reply, overdue expiry processing, missing queue jobs and
an assigned rider who has gone offline.

For the walkthrough, create a READY order with no online rider and inspect the
explanation. Send a rider location, inspect the pending offer countdown, then accept
and inspect the assigned result. Use `scripts/admin.cjs` from a trusted environment
to issue the admin JWT. The endpoint is read-only and makes no AI calls.
Observations may change concurrently and are not a historical reconstruction of
rider distances. `test/ops.mjs` verifies authorization and the main explanation flow.
