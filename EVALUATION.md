# Tomato Live evaluation report

[Render API](https://tomato-live-api-whcb.onrender.com/) · [Swagger](https://tomato-live-api-whcb.onrender.com/docs) · [Dispatch lab](https://tomato-live-api-whcb.onrender.com/store/lab.html) · [Tested release 97b0c25](https://github.com/venuyelumala-dev/tomato-live/commit/97b0c25ff528a3b4da109fbf3be220e11d7b7358)

**300/300 assigned by 115.333 seconds.** The hosted run recorded 2,400 scheduled pings, zero request errors, zero duplicate accepts and zero observed capacity violations. At the two-minute cutoff 281 were delivered. All 300 deliveries were verified after 12.999 additional seconds.

These are reproducible project checks for the supplied rubric. The event organizer runs its own simulator and awards points.

| Criterion | Points available | Status | Evidence |
| --- | ---: | --- | --- |
| API design and auth | 10 | PASS | [Preflight](evidence/paired-preflight.json) and [smoke](evidence/paired-smoke.json) cover Swagger, JWTs, ownership, input validation and errors. The [ops test](test/ops.mjs) exercises the admin role locally. |
| State machine and idempotency | 15 | PASS | [Contract tests](test/api.mjs) include 50 simultaneous same-key creates, payload conflict, unpaid acceptance, cancellation rules and illegal transitions. |
| Location store | 10 | PASS | [Redis GEO](src/locations.ts) atomically stores, expires and publishes the latest fix. [Expiry check](evidence/paired-expiry.json) tests silent riders and the next eligible rider. |
| Dispatch under concurrency | 20 | PASS | [Hosted simulation](evidence/paired-hosted.json) and [local SQL audit](evidence/paired-local.json) check a 100-rider fleet with 300 orders in 120 seconds. |
| Realtime tracking and ETA | 15 | PASS | [Customer SSE](evidence/paired-smoke.json) and [shared ETA](evidence/paired-route.json) cover movement and completion. The [silence test](test/timeout.mjs) also verifies clearing and restoring a live fix. |
| Payment webhook | 10 | PASS | [Smoke](evidence/paired-smoke.json) checks signed payment, wrong signature, stale timestamp and replay. [Contract tests](test/api.mjs) also reject incorrect amount and reused payment ID. |
| AI support | 10 | PASS | [Live tool calls](evidence/paired-support.json) for both questions, customer access control and offline classification. [Availability tests](test/support-availability.mjs) exercise provider failure. |
| Engineering | 10 | PASS | [18 tests](evidence/paired-regression.txt) with two workers, [deployment](README.md#deployment), [API guide](README.md#try-the-flow-in-swagger) and run reports. |
| Bonus | Up to 30 | PASS | [Live paired route and surge receipts](evidence/paired-route.json), [priority and race tests](test/routes.mjs), [actor-specific throttling](evidence/paired-smoke.json). |

## What to show in the walkthrough

- **Concurrent acceptance.** A unique queue job serializes acceptance and timeout. The worker locks the rider row and reserves a slot in the same SQL statement as the offer. A partial unique index limits each order to one pending or accepted offer. Delivery releases a slot only on a successful status transition.
- **Late rider.** After the job lock, the database clock decides whether the offer is still valid. The live check saw the next rider's offer after 30.632 seconds and HTTP 409 for the late acceptance. After 61.622 seconds of silence only the refreshed rider received the new order.
- **Location traffic.** A single Lua operation updates GEO, renews the 60-second position key and publishes the point. There are no synchronous SQL writes on the ping path. Live streams only prepare tracking updates for connected viewers.
- **Two stops.** The live demo used one rider for two accepted orders. Both surge receipts recorded rank 1. A shared pickup cut estimated outbound distance from 3,336 to 2,335 metres on this synthetic route. Stop 2's stream showed 557 → 344 → 60 → 0 seconds. No other customer's drop address is sent.
- **AI support.** Gemini 3.1 Flash Lite selected the status and delay tools. The first result showed PICKED_UP with a 474-second ETA. After 61.510 seconds of silence the result showed RIDER_OFFLINE with a null ETA. A different customer received HTTP 403. This run verified the backup provider path. It does not confirm primary Gemma availability.

## Good-to-have checks

- **G1 passed.** [Dispatch races](test/dispatch.mjs) cover simultaneous accepts and delivery attempts. A separate [burst](evidence/paired-burst.txt) directly seeded READY rows, so its timing is excluded from the API benchmark.
- **G2 passed.** [Default workload](evidence/paired-200.json) with 200 orders, 100 moving riders and 2,400 scheduled pings passed the SQL audit. All orders were assigned by 113.705 seconds and 191 were delivered by the cutoff. All 200 were verified after the drain.

## Benchmark conditions

The [deployment record](evidence/paired-deployment.json) includes the tested commit and SHA-256 hashes of the client scripts matched against the repository. The repository simulator ran unchanged over public HTTPS from a temporary Vercel Hobby client in Northern Virginia to the awake Render Free service in Oregon. Twenty restaurants, 300 customers, 100 riders with two slots each, new orders through 112.8 seconds, five-second pings and two-second polls. The assignment deadline stayed at 120 seconds. The later drain allowed already-assigned trips to finish. Hosted checks use public API observations. The isolated local run additionally reconciled database reservations, queue rows and accepted offers.

See the [run comparison](README.md#shared-route-release) and [reproduction commands](README.md#evaluation-workload). A two-minute workload does not establish sustained 50,000-order daily performance. Render Free can sleep and external model availability varies. Distance savings and ETAs use straight-line estimates without real-time traffic.

## Repository eligibility

The [public repository](https://github.com/venuyelumala-dev/tomato-live) was created on December 23, 2026 at 18:15:49 UTC according to GitHub. The brief unlock timestamp was unavailable, so the timing requirement remains **UNVERIFIED**.
