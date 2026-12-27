# Tomato Live • Orders and dispatch

[Storefront](https://tomato-live-api-whcb.onrender.com/) · [Swagger](https://tomato-live-api-whcb.onrender.com/docs) · [Dispatch lab](https://tomato-live-api-whcb.onrender.com/store/lab.html) · [Architecture and data model](ARCHITECTURE.md)

The NestJS API, dispatch worker and SSE gateway share a single Node.js process. PostgreSQL stores orders and reservations. Redis stores live rider positions. The hosted demo accepts synthetic orders and simulated payments only.

**Try the [live concurrency test](https://tomato-live-api-whcb.onrender.com/store/lab.html#race).** Choose **Run live test** to race six requests for one offer. The lab shows each HTTP response and follows three orders through a rider’s two slots. No login or local setup is needed.

## Feature status

| Area | Status | Scope |
| --- | --- | --- |
| Identity and API | Implemented | Four JWT roles, validation, consistent errors and OpenAPI |
| Order lifecycle | Implemented | Customer-scoped idempotency, payment gate and cancellation before READY |
| Rider locations | Implemented | Redis GEO lookup, five-second pings and 60-second expiry |
| Dispatch | Implemented | Durable queue, nearest eligible rider, 30-second offers and capacity reservations |
| Tracking | Implemented | Customer SSE with live movement, status, offline handling and estimated arrival |
| Payments | Implemented for the mock provider | Raw-body HMAC, timestamp, exact amount and replay checks. No real charges or refunds. |
| Support and operations | Implemented | Order tools, Gemini integration, verified fallback, delay classification and admin diagnostics |
| Shared routes | Implemented | Optional two-order pickup at one kitchen, ordered stops and bounded detour |
| Surge and throttling | Implemented | Demand-based job priority and a per-actor limit on support questions |
| Developer tools | Included | Interactive concurrency test, capacity audit, moving-rider simulator, API smoke checks and a demo storefront |

The [local setup](#local-setup) uses Node.js 24, Docker Compose and the [environment template](.env.example). See [test logins](#test-logins) for credentials and the [AI usage log](#ai-usage-log) for how AI was used during development and at runtime.

## Test logins

The API issues temporary JWTs for synthetic actors. The storefront creates its own demo session on checkout. For Swagger, open [the API docs](https://tomato-live-api-whcb.onrender.com/docs), expand `POST /api/eval/actors`, choose **Try it out** and submit the JSON below. You can also run this command from a trusted terminal.

```bash
BASE=https://tomato-live-api-whcb.onrender.com
curl -fsS "$BASE/api/eval/actors" -H 'Content-Type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":17.38,"lng":78.48},"rider_capacity":2}'
```

| Role | Credential | What to try |
| --- | --- | --- |
| Customer | `customers[0].token` | Create an order using `restaurants[0].id`, track it and ask support |
| Restaurant | `restaurants[0].token` | Accept its paid order and mark it READY |
| Rider | `riders[0].token` | Use `riders[0].id` to send a location, poll and accept offers |
| Admin | Run `node --env-file=.env scripts/admin.cjs` on your trusted local setup | Inspect `GET /api/ops/orders/{id}/dispatch-explain` on the same setup |

In Swagger's **Authorize** dialog paste only the token. Log out before switching roles. In HTTP clients send `Authorization: Bearer <token>`. Keep the IDs and tokens from the same response together. Actor tokens last 24 hours. Admin tokens last one hour and require the same database and signing key as the API. The public fixture endpoint cannot issue admin tokens. Never commit a token or share real credentials.


## Reproduce an acceptance race

The [concurrency test](public/race.mjs) uses ordinary authenticated HTTP requests. The browser launches requests together. Arrival order depends on the network.

1. Send each of three checkouts twice. Each pair shares an idempotency key and must return one order ID.
2. Pay all three orders and mark them READY. Bring one two-slot rider online. Two pending offers fill both slots.
3. Send six accept requests for one offer. Exactly one must return HTTP 200 with the correct IDs. The five others must return HTTP 409. Accept the other offer and check that the third order has no dispatch attempts yet.
4. Deliver one order. Verify that the waiting order gets the next offer. Complete the remaining deliveries and check each order’s receipt for one accepted offer.

`GET /api/riders/{id}/capacity` requires that rider’s JWT. At each checkpoint, one SQL statement compares the stored slot counter with the rider’s pending offers and active orders. The test stops on a mismatch. **Download JSON** saves the successful run’s HTTP outcomes, counts and synthetic order references without tokens, payment tickets or locations.

The [integration tests](test/lab.mjs) independently check the final database rows. The [100-rider workload](scripts/simulate.mjs) runs separately.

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
4. Deliver in that sequence using each order's original status endpoint. Delivering stop 2 first returns 409. Each completed order releases its own slot once. At the first handoff the second customer's open SSE stream receives a fresh `status` event with `stops_before: 0` and a recalculated ETA, even before the next rider ping.

The planner compares two separate outbound Haversine distances with kitchen → closer drop → farther drop. It requires at least 100 m of estimated saving with at most 400 m of extra distance for stop 2. It assumes no return trip. These figures estimate distance without traffic or street routing. Until the first delivery is complete, the second ETA includes the intermediate leg and 60 seconds for handoff. The stream includes `route_stop` and `stops_before` without the other order's ID or destination. On position expiry an open stream sends a location event with null position and ETA. A new ping resumes tracking.

Support has a Redis limit of 10 requests per authenticated actor per minute with HTTP 429 and `Retry-After`. Ops and support share one delay classifier. See [the admin explainer](#ops-dispatch-explainer).

## Storefront walkthrough

Open the [demo storefront](https://tomato-live-api-whcb.onrender.com/) or visit `/` on the local server. Browse the sample menu, pick an area, add a dish and place the demo order. Choose **Run delivery demo** for automatic progression, or use the restaurant and rider buttons one step at a time. Ask support questions during delivery. Closing the tracking dialog pauses the walkthrough. Reopen it from **My orders** to continue.

This is a single-browser demonstration. Menu items, prices, ratings and area names are sample content. The browser keeps the cart, line items, order references and demo credentials in session storage. Favorites persist locally. Orders, payments, dispatch, tracking and support use the server. Rider movement follows a simulated route with real API pings. The strip shows progress along that route, not a street map.

Checkout requires `EVAL_ENABLED=true`. Each demo session creates synthetic actors in a separate randomized area. The payment simulator accepts only its own customer and restaurant pair and submits the stored total to the existing signed webhook over loopback. No real payments are taken. Never enable the evaluation fixture issuer on a production commerce service.

Assets are served locally. Food photos come from Unsplash. Plus Jakarta Sans and Lucide icons include their licenses under `public/`.

## Before a live demo

Run `node scripts/preflight.mjs` just before the demo. It targets the public Render service by default. Set `SIM_BASE_URL` to check another environment. The command waits up to 90 seconds for the database and Redis health check, then verifies Swagger and ten documented API operations. It exits with an error on failure. It creates no orders and requires no secrets.

Render Free can sleep between visits. Run the check separately from the official test. It cannot prevent an idle service from sleeping again, and it leaves the evaluation clock and workload unchanged.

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

With the API running, `npm test` runs the HTTP contract, location validation, parallel acceptance and delivery, and a wall-clock check of the 30-second offer and 60-second location windows. Allow at least a minute. To exercise multiple workers, start a second instance with `PORT=3012 npm start` against the same test stores and leave the test terminal on the original port.

`npm run test:burst` is an optional dispatch stress check. It directly seeds 300 READY orders and queue rows as one burst, observes pending offers in PostgreSQL and drives 100 riders via authenticated HTTP. Each rider has two slots. The first 100 deliveries are completed to free capacity for the remaining orders. The check verifies one accepted offer per order, matching assignments, capacity counters and no remaining jobs for those orders. Checkout and live movement are outside this test.

## Deployment

Build with docker build -t tomato-live . and supply DATABASE_URL, REDIS_URL, JWT_SECRET, WEBHOOK_SECRET, PORT and EVAL_ENABLED at runtime. The image runs migrations before startup. Use isolated evaluation infrastructure with the brief's test secret and enabled actor creation. Disable evaluation and replace test secrets for any other deployment. Never expose the local Compose database credentials publicly.

The [Render Blueprint](render.yaml) provisions the API and a private Key Value instance. Supply a direct PostgreSQL URL in `DATABASE_URL`. For Neon, use the direct endpoint with `sslmode=require` in the same region as the app. The service verifies the Neon certificate. The Blueprint generates `JWT_SECRET` on creation. Set `WEBHOOK_SECRET` using the mock provider value specified by the organizer and supply `GEMINI_API_KEY` privately. Configure existing services in the Render dashboard. Validate `/health` and `/docs` after deployment.

Render Free may sleep when idle. The next request wakes the web service. Startup applies pending migrations, then the worker resumes queued jobs from PostgreSQL. Redis holds temporary positions. Riders must send a fresh ping after a Redis restart.

## Simulator

Use an isolated stack with `EVAL_ENABLED=true` and the matching webhook secret. The default `npm run simulate` workload creates 200 orders and 100 moving riders. The commands below run the 300-order scenario. Riders send location pings every five seconds and poll offers every two seconds. The simulator measures assignments within the 120-second window separately from deliveries completed afterward.

```bash
# Local API with read-only SQL reconciliation against the same database
npm run test:eval

# Hosted API using the matching WEBHOOK_SECRET from your environment
SIM_BASE_URL=https://tomato-live-api-whcb.onrender.com npm run simulate -- --orders 300 --riders 100 --duration 120 --out hosted-evaluation.json
```

To avoid overlap with other active riders or outstanding jobs, choose a fresh grid using `--origin-lat` and `--origin-lng`. Use `--audit-db` only when the simulator has access to the target database.

## Live tracking and support

`GET /api/orders/{id}/track` is an authenticated customer SSE stream. Send `Authorization: Bearer <customer JWT>`, accept `text/event-stream`, and reconnect to obtain a new `snapshot`. The stream sends `snapshot`, `status`, and `location` events. Each contains the current order status and an `eta_seconds` value where one can be calculated. Redis Pub/Sub carries events across app instances. Heartbeats are sent every 15 seconds. The rider sends location pings through the existing API. A completed order has ETA 0. Other missing location data produces `null`.

The ETA uses Haversine distance, a 1.3 road multiplier, 22 km/h average speed, and a 3-minute pickup allowance before pickup. It is an estimate without live traffic information. `POST /api/support/ask` takes `{"order_id":"<UUID>","question":"where is my order?"}` or `{"order_id":"<UUID>","question":"why is it late?"}`. The caller must own the order or be an admin. The response includes `provider_tools` (allowlisted tool names requested by the model), `answer_source` (`gemini_tools` for successful provider tool use or `verified_fallback` for a local answer), `answer`, `order_status`, `eta_seconds`, and `delay_reason`. Support reads order status, rider location, and ETA through restricted backend tools. It classifies rider assignment delay after five minutes and general delivery delay after 45 minutes. Without supporting evidence, the reason is `UNKNOWN`.

### Gemini availability

Set `GEMINI_API_KEY` in the service secret store. The same key is used for both models. Never put the key in the repository or a request to the Tomato API. The endpoint checks ownership before provider access. The provider has a shared eight-second deadline.

1. The primary model defaults to `gemma-4-31b-it` (`GEMINI_MODEL`). It requests tools and selects wording from verified order facts. A 429 or 503 may be retried once within the primary budget. Only an exact match to the server’s allowed wording is accepted.
2. With failover enabled, the primary gets up to 2.8 seconds. On failure the API tries `gemini-3.1-flash-lite` (`GEMINI_FALLBACK_MODEL`) through Gemini’s native function-calling API. Further questions skip the unavailable primary for 60 seconds per server process. The backup receives the approved question and tool declarations. The first backup request has a 2.5-second limit. A timeout, connection failure or HTTP 502, 503 or 504 permits one retry within the original eight seconds. Rate limits and rejected tool calls do not trigger a backup retry. If the ETA changes during generation, the server discards the old wording and returns fresh order facts. Its per-question allowlist requires `get_order_status` for location and `get_delay_reason` for lateness. It cannot choose an order ID. The server validates the requested tool, checks access again, and renders its result from fresh order data. Set `GEMINI_FALLBACK_MODEL=off` to use only the primary with the full eight seconds.
3. Without a key, or if neither model supplies a valid response, the API returns a deterministic answer from the same order tools. No model gets credit for this answer.

| `answer_source` | `answer_mode` | Meaning |
| --- | --- | --- |
| `gemini_tools` | `verified_text` | The primary picked a verified answer after using tools. |
| `gemini_tools` | `tool_result` | Gemini selected a tool and the server formatted its result. |
| `verified_fallback` | `deterministic` | The backend answered directly and `provider_model` is null. |

`provider_model` identifies the model used for a verified answer. `provider_tools` lists validated tool requests. Check `answer_source` too, since a model may call tools and then fail to produce safe text.

Completed orders are classified against the 45-minute target. The SSE gateway buffers live events while obtaining the initial snapshot, then sends that snapshot followed by the buffered events. `test/support-classifier.mjs` and `test/day3.mjs` verify these behaviours.

## Performance changes and verification

A single Redis Lua call updates GEO, refreshes the 60-second position TTL and publishes the movement. The ping handler makes no PostgreSQL calls. Each SSE gateway routes movement to local subscribers for the assigned rider. It checks the order is still active before forwarding a position, and serializes events per connection. Status changes publish the order state, rider ID and route metadata. Only connected streams prepare event snapshots. A delivered order no longer includes the rider’s position.

After a READY transaction commits, the API wakes the asynchronous worker. An idle poll every 200 ms covers missed signals and jobs written by another instance. The worker shares an eight-connection PostgreSQL pool with the API and runs up to four claims concurrently. Acceptance checks ownership and locks the job in one query, then verifies rider presence and the 30-second deadline before assigning the reserved slot.

JSON responses expose `Server-Timing` for app processing time. An atomic Redis counter limits `POST /api/support/ask` to ten validated requests per authenticated actor in a 60-second window, including attempts to read someone else's order. Further calls return HTTP 429 with `Retry-After`.

Run `SIM_BASE_URL=https://tomato-live-api-whcb.onrender.com node --env-file=.env scripts/smoke.mjs` with the test webhook secret. This creates synthetic actors and one order, checks auth, payments, assignment and tracking, and exercises both support questions and throttling. Use an isolated demo environment with the evaluation hook enabled. Never enable the fixture issuer or use the shared test webhook secret for real orders.

### Additional checks

For an optional same-region check on an isolated Render demo, set `RELEASE_CHECK_UNTIL` to a Unix timestamp in milliseconds up to 15 minutes ahead and deploy. Leave it unset or `0` in normal operation. The [startup check](scripts/render-check.mjs) waits 60 seconds, claims the run once in Redis, checks the public URL and starts the existing 100-rider, 300-order simulator. It requires `EVAL_ENABLED=true`, creates real demo records and shares CPU with the API. Inspect the private service logs for `release-check summary` and reset the setting to `0`. Run a separate remote test to measure performance across regions.

Set `SIM_BASE_URL` and the matching `WEBHOOK_SECRET` for the target API. Use `node --env-file=.env evidence/check-expiry.mjs` to exercise the 30-second offer timeout and 60-second location window. The optional `node evidence/probe.mjs` command measures response times on the public Render health endpoint.

Run `node --env-file=.env scripts/verify-support.mjs support-check.json` to check both support questions before and after rider silence.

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

## AI usage log

This is a task-level record of AI assistance during the solo build. It distinguishes development tools from the models the service calls when it is running.

| Stage | Tool | Assistance | How to check the work |
| --- | --- | --- | --- |
| API and payments | OpenAI Codex | Drafted NestJS handlers, role checks, request validation, migrations and signed payment handling | Inspect [orders](src/orders.ts), [payments](src/payments.ts) and [contract tests](test/api.mjs) |
| Dispatch and concurrency | OpenAI Codex | Worked through capacity races, worker wakeups, job locking, offer expiry and Redis location storage | Trace [worker claims](src/dispatch.ts) and [rider acceptance](src/riders.ts). Run the [race tests](test/dispatch.mjs), [wakeup and lock tests](test/dispatch-wakeup.mjs) and [timeout test](test/timeout.mjs). |
| Tracking and support | OpenAI Codex | Implemented SSE, ETA calculations, constrained tool calls, provider failover and delay classification | Inspect [tracking](src/tracking.ts) and [support](src/support.ts). Exercise [provider failures](test/support-availability.mjs). |
| Simulation and deployment | OpenAI Codex | Drafted simulator scripts, analyzed latency, configured the hosted demo, rehearsed the database transfer and wrote documentation | Review [workload generation](scripts/simulate.mjs), [release setup](Dockerfile) and [architecture](ARCHITECTURE.md) |
| Storefront and shared deliveries | OpenAI Codex | Implemented the demo interface, route planning, demand prioritization and assignment receipts | Follow [the shared journey](public/journey.mjs) and [route tests](test/routes.mjs) |
| Concurrency demo and API contracts | OpenAI Codex | Added rider capacity reconciliation, the live race, immediate ETA refresh on handoff and OpenAPI response schemas | Run [lab tests](test/lab.mjs) and [Swagger contract checks](test/openapi.mjs) |
| Runtime customer support | Google Gemini API | Gemma requests allowlisted tools. The backup model selects a permitted tool for the question. | Check the response's `answer_source`, `answer_mode`, `provider_model` and `provider_tools` fields. |

The registered primary tool names are `get_order_status`, `get_rider_location`, `get_order_eta`, `get_delay_reason` and `get_safe_answers`. The backup can request `get_order_status` for “where is my order?” or `get_delay_reason` for “why is it late?”. The service binds the request to the authorized order and verifies the answer against backend facts. Models cannot change payments, reserve riders or advance an order.

The primary provider can receive the question, approved answers and requested order facts, including rider coordinates. Use synthetic locations in this demo. The backup receives only a supported question and tool definitions. No provider key is needed for local deterministic responses.
