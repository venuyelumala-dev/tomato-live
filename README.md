# Tomato Live • Day 1

NestJS API with PostgreSQL and Prisma. Node 24 and Docker Compose required.
Redis is provisioned for Day 2. No dispatch consumer runs yet.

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

Open http://localhost:3000/docs or fetch /docs-json. Check GET /health.
Run npm test in a second terminal against the running local server and a disposable database.
The test creates records including READY jobs. Use a fresh database before simulating dispatch.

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
   See test/api.mjs for a working signer. The clock tolerance is 300 seconds. Duplicate events or amounts that differ from total return 409. Payment sets paid_at and leaves the order PLACED.
4. As the owning restaurant POST /api/orders/{id}/status with `{"status":"ACCEPTED"}` then `{"status":"READY"}`. Only a paid PLACED order can be accepted. READY writes one DispatchJob atomically. Only the assigned rider can progress to PICKED_UP and then DELIVERED once assignment is implemented.
5. GET /api/orders/{id} allows the participants and admins. Customers and restaurants can cancel their own PLACED or ACCEPTED orders. Admins can cancel either state globally. Refunds are outside the mock provider flow. Use `node --env-file=.env scripts/admin.cjs` from a trusted terminal for a one-hour admin token. Keep tokens private.

Errors use `{"error":{"code":"CONFLICT","message":"Payment required"}}`.

## Deployment

Build with docker build -t tomato-live . and supply DATABASE_URL, JWT_SECRET, WEBHOOK_SECRET, PORT and EVAL_ENABLED at runtime. The image runs migrations before startup. Use isolated evaluation infrastructure with the brief's test secret and enabled actor creation. Disable evaluation and replace test secrets for any other deployment. Never expose the local Compose database credentials publicly.
