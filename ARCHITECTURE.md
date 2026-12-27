# Tomato Live architecture

Tomato Live runs the HTTP API, a queue consumer and an SSE gateway in one NestJS process. The restaurant's READY request commits an order transition and a durable queue entry together. Only the asynchronous worker searches for riders and issues offers.

## Components

```mermaid
flowchart LR
    customer[Customer] -->|Orders and support| api
    kitchen[Restaurant] -->|Accept and mark ready| api
    rider[Rider] -->|Ping, poll and accept| api
    pay[Mock payment provider] -->|Signed raw JSON| api
    subgraph app["Render web service"]
        api[HTTP API and JWT guards]
        worker[Dispatch worker]
        gateway[Customer SSE gateway]
        tools[Authorized support tools]
    end
    api -->|Orders, payments, queue| db[(PostgreSQL)]
    worker -->|Claim due jobs and reserve slots| db
    worker -->|Search online riders by distance| redis[(Redis GEO and TTL)]
    api -->|Atomic ping and event publishing| redis
    redis -->|Movement and status events| gateway
    gateway -->|Check ownership and active trip| db
    gateway -->|Location, status and ETA| customer
    api --> tools
    tools --> db
    tools --> redis
    tools <-->|Restricted tool selection| model[Gemini API]
```

The [HTTP entry point](src/main.ts) configures validation, a common error envelope, raw request bytes for payment signatures and Swagger. JWTs identify the actor and role. Order routes check participation. Customer tracking and support are limited to the owner and admins. The [rider endpoints](src/riders.ts) also require the URL ID to match the signed rider.

## Data model

```mermaid
erDiagram
    Actor ||--o{ Order : places
    Actor ||--o{ Order : prepares
    Actor o|--o{ Order : delivers
    Actor ||--o{ Offer : receives
    Order ||--o| Payment : has
    Order ||--o| DispatchJob : queues
    Order ||--o{ Offer : attempts
    Actor {
        string id PK
        string role
        float lat
        float lng
        int capacity
        int used
    }
    Order {
        string id PK
        string customer_id FK
        string restaurant_id FK
        string rider_id FK
        string status
        int total
        json delivery
        string key
        string hash
        datetime paid_at
        string route_id
        int route_stop
    }
    Payment {
        string id PK
        string order_id FK, UK
        int amount
    }
    DispatchJob {
        string order_id PK, FK
        datetime due
        datetime created_at
    }
    Offer {
        string offer_id PK
        string order_id FK
        string rider_id FK
        string state
        datetime expires_at
        datetime accepted_at
        int open_orders
        int nearby_count
        int rider_rank
        datetime ready_at
    }
```

See the [Prisma schema](prisma/schema.prisma) and [SQL migrations](prisma/migrations) for the complete column list, partial unique index and check constraints. Actor coordinates locate the restaurant. Live rider fixes reside in Redis.

| Invariant | Enforcement |
| --- | --- |
| A retried checkout creates one order | Unique `(customer_id, key)` and a hash of restaurant, total and delivery coordinates. A changed request under the same key returns 409. |
| One successful payment per order | Unique payment ID and unique order ID. The conditional update and insert share a SQL statement, so a duplicate event rolls back both. |
| One live offer per order | A partial unique index includes PENDING and ACCEPTED. EXPIRED offers remain as history. |
| Pending offers consume capacity | The worker locks an eligible actor and reserves one slot in the same transaction as the offer. A check bounds `used` between zero and capacity. |
| Two drops keep their order | Paired pickup locks both orders in ID order. Unique `(route_id, route_stop)` and the delivery guard prevent duplicate or out-of-order stops. |

The [rider capacity endpoint](src/riders.ts) checks the reservation counter independently. One read-only SQL statement sees the rider, PENDING offers and assigned READY or PICKED_UP orders in the same PostgreSQL snapshot. This avoids mixing a pre-acceptance pending count with a post-acceptance active count. A timed-out offer still holds a slot until the expiry transaction commits. The endpoint reports discrepancies without repairing them. It runs on demand, so pings and dispatch claims incur no extra queries.

## From payment to delivery

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant A as API
    participant P as PostgreSQL
    participant W as Worker
    participant G as Redis
    participant D as Rider
    R->>A: ACCEPTED on paid PLACED order
    A->>P: Check payment and transition
    R->>A: READY
    A->>P: Change state and enqueue atomically
    A-->>W: Wake the local worker after commit
    A-->>R: READY
    W->>P: Read bounded page of due jobs
    W->>G: Find online riders within radius
    W->>P: Reclaim job, reserve slot, create offer with deadline
    D->>A: Poll offers
    A-->>D: Offer ID and order ID
    alt Accepted before deadline
        D->>A: Accept offer
        A->>P: Lock job, verify deadline, assign and remove job
        A->>G: Publish assignment
        D->>A: PICKED_UP then DELIVERED
        A->>P: Release one slot on successful delivery
    else Offer times out
        W->>P: Expire pending offer and release slot once
        W->>G: Search again for the next eligible rider
    end
```

- **Payment and cancellation.** The webhook checks HMAC-SHA256 over the timestamp, a dot and the exact request body. The clock tolerance is five minutes. The restaurant accepts only a paid PLACED order. The owning customer, restaurant or an admin may cancel before READY. The mock flow has no refund processing.
- **Concurrency.** The [worker](src/dispatch.ts) reads candidates before locking to keep Redis searches outside the claim transaction. It reclaims a due job with `FOR UPDATE SKIP LOCKED`. Four claims can run concurrently. Acceptance and expiry serialize on that job. Acceptance rechecks online status and the database clock after acquiring the lock. A late request gets 409 even if cleanup has not run. Pending reservations become active without incrementing the counter again.
- **Worker scheduling.** Once READY commits, the API signals the local worker to run on the next timer turn. Signals during the same queue read trigger one follow-up read. The worker also polls every 200 ms when idle so missed signals, jobs from other instances and offer deadlines still get handled. PostgreSQL holds the durable jobs.
- **Offer reads.** Authenticated polls arriving in one event-loop turn share a read for up to 128 distinct riders. The API checks ownership first, selects only pending and unexpired offers, and returns each rider's own rows. A new poll cannot join a query that has already started. The response is marked `no-store`.
- **Fairness.** Untried riders are considered in distance order. A timed-out rider has a 30-second cooldown for the same order. Within a due page, demand above the nearby online headcount gives a kitchen priority. Jobs aged at least five seconds take precedence. The headcount is an estimate of supply. SQL remains authoritative for capacity.
- **Shared pickup.** The rider may combine two accepted orders from one kitchen when estimated outbound savings reach 100 m and the second detour stays within 400 m. Each delivery releases its own reservation. See [route planning](src/routes.ts).

## Location, tracking and support

A single [Redis Lua operation](src/locations.ts) updates GEO, replaces the latest position with a 60-second TTL and publishes movement. A five-second ping never writes to PostgreSQL. GEO members lack individual expiries, so every search checks the position key. A periodic scan reclaims stale members. A fresh ping restores visibility.

After the first delivery on a shared route commits, the gateway publishes a refresh signal on the route’s internal Redis channel. Only streams for the second active stop listen for that signal. They verify the assignment and recalculate the ETA from the current rider fix. The signal contains no customer, order or location data. If a notification is missed, the next movement or reconnect also recomputes the remaining route.

The [SSE gateway](src/tracking.ts) subscribes before reading the initial snapshot, buffers changes until authorization and sends a heartbeat every 15 seconds. It checks active assignments before forwarding movement. An expired fix clears the location and ETA. Reconnect to receive a current snapshot. ETA uses Haversine distance, a 1.3 road multiplier, 22 km/h average speed, pickup time and any preceding drop. No other customer's order ID or address appears in the stream.

[Support tools](src/support.ts) load the authorized order, its rider fix, ETA and delay classification. Missing facts yield a null ETA or UNKNOWN reason. The model can request only allowlisted tools. Server code verifies the selected answer and falls back to current facts on provider failure. Redis limits each authenticated actor to ten questions per minute. The [admin explainer](src/ops.ts) shares the classifier and reads offer history without calling a model.

## Trade-offs and recovery

| Decision | Benefit | Cost and recovery |
| --- | --- | --- |
| PostgreSQL queue in the API deployment | Atomic enqueue and fewer services | HTTP and worker queries share eight connections. Bounded batches and four claims limit contention. Committed jobs remain due across process restarts. |
| Redis for presence and Pub/Sub | Fast writes and cross-process fan-out | No durable GPS history or event replay. Reconnect for a snapshot. After Redis loss riders must ping again. |
| Reserve before acceptance | Prevents parallel offers exceeding capacity | A silent rider can hold a slot for 30 seconds. The expiry worker releases it. An already accepted trip requires operational follow-up if the rider disappears. |
| Distance-based routing | Predictable, explainable estimates | No road closures or live traffic. Savings compare outbound distances. |
| Free managed hosting | Low operating cost for a demo | Idle services can sleep. While the API sleeps, workers pause. Acceptance still uses the database deadline on wake. Provider quotas and maintenance can affect availability. |

For setup, role credentials, exact request bodies, the AI usage log and simulator commands, see the [README](README.md).
