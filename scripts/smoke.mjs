// Exercise only newly-created evaluation actors and orders. Never print JWTs.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { writeFile } from "node:fs/promises";

const base =
  process.env.SIM_BASE_URL || "http://127.0.0.1:" + (process.env.PORT || 3000);
assert.ok(process.env.WEBHOOK_SECRET);
assert.ok(
  base.startsWith("https://") || /^http:\/\/127\.0\.0\.1:\d+$/.test(base),
);
const result = { base, startedAt: new Date().toISOString(), checks: [] };
const seen = [];
async function call(
  path,
  actor,
  body,
  expected = body ? 201 : 200,
  headers = {},
) {
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers: {
      ...(body && { "content-type": "application/json" }),
      ...(actor && { authorization: "Bearer " + actor.token }),
      ...headers,
    },
    signal: AbortSignal.timeout(65000),
    redirect: "error",
  });
  assert.equal(response.status, expected, path + " HTTP " + response.status);
  if (response.headers.get("content-type")?.includes("text/event-stream"))
    return response;
  if (path === "/docs") return response.text();
  const json = await response.json();
  if (expected >= 400) assert.ok(json.error.code && json.error.message);
  if (expected === 429) {
    result.retryAfter = Number(response.headers.get("retry-after"));
    assert.ok(result.retryAfter > 0 && result.retryAfter <= 60);
  }
  return json;
}
assert.equal((await call("/health")).ok, true);
assert.match(await call("/docs"), /swagger-ui/i);
const spec = await call("/docs-json");
for (const route of [
  "orders",
  "orders/{id}",
  "orders/{id}/status",
  "orders/{id}/track",
  "riders/{id}/location",
  "riders/{id}/offers",
  "riders/{id}/offers/{offerId}/accept",
  "eval/actors",
  "payments/webhook",
  "support/ask",
])
  assert.ok(spec.paths["/api/" + route], route);
result.checks.push("health, Swagger UI and OpenAPI routes");
const near = { lat: 27.3, lng: Math.random() * 240 - 120 };
const {
  customers: [owner, other],
  restaurants: [shop],
  riders: [rider, far],
} = await call("/api/eval/actors", null, {
  riders: 2,
  restaurants: 1,
  customers: 2,
  rider_capacity: 2,
  near,
});
const delivery = { ...near, lat: near.lat + 0.02 };
const data = { restaurant_id: shop.id, total: 500, delivery };
const key = { "Idempotency-Key": randomUUID() };
const create = (who, expected) => call("/api/orders", who, data, expected, key);
await create(null, 401);
await create(shop, 403);
await call("/api/orders", owner, { ...data, total: -1 }, 400, key);
const [a, b] = await Promise.all([create(owner), create(owner)]);
assert.equal(a.id, b.id);
assert.equal(a.total, 500);
const path = "/api/orders/" + a.id;
const change = (who, status, expected) =>
  call(path + "/status", who, { status }, expected);
await change(shop, "READY", 409);
await change(shop, "ACCEPTED", 409);
await call(path + "/track", other, null, 403);
await call("/api/ops/orders/" + a.id + "/dispatch-explain", owner, null, 403);
result.checks.push(
  "auth, validation, error envelope, idempotency, ownership, illegal and unpaid transitions",
);
const event = {
  id: randomUUID(),
  type: "payment.succeeded",
  data: { order_id: a.id, amount: a.total },
};
const pay = (age, expected, secret = process.env.WEBHOOK_SECRET) => {
  const t = Math.floor(Date.now() / 1000) - age;
  const mac = createHmac("sha256", secret)
    .update(t + "." + JSON.stringify(event))
    .digest("hex");
  return call("/api/payments/webhook", null, event, expected, {
    "X-Signature": "t=" + t + ",v1=" + mac,
  });
};
await pay(0, 401, "invalid");
await pay(320, 401);
await pay(0, 200);
await pay(0, 409);
result.checks.push(
  "forged, stale and replayed payments rejected, valid payment accepted",
);
const stream = await call(path + "/track", owner);
const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
let buffer = "";
async function until(type, status) {
  for (;;) {
    const split = buffer.indexOf("\n\n");
    if (split < 0) {
      const next = await reader.read();
      assert.ok(!next.done);
      buffer += next.value;
      continue;
    }
    const chunk = buffer.slice(0, split);
    buffer = buffer.slice(split + 2);
    const line = chunk.split("\n").find((l) => l.startsWith("data: "));
    if (!line) continue;
    const item = JSON.parse(line.slice(6));
    assert.equal(item.order_id, a.id);
    seen.push([item.type, item.status, item.eta_seconds]);
    if (item.type === type && item.status === status) return item;
  }
}
const route = (who) => "/api/riders/" + who.id;
const ping = (who, point) => call(route(who) + "/location", who, point, 200);
try {
  await until("snapshot", "PLACED");
  await ping(far, { ...near, lat: near.lat + 0.01 });
  await ping(rider, near);
  await change(shop, "ACCEPTED");
  await change(shop, "READY");
  let offer;
  for (let i = 0; i < 24 && !offer; i++) {
    await sleep(250);
    offer = (await call(route(rider) + "/offers", rider)).offers.find(
      (o) => o.order_id === a.id,
    );
  }
  assert.ok(offer, "nearest rider should receive offer");
  const accept = route(rider) + "/offers/" + offer.offer_id + "/accept";
  await call(accept, rider, {}, 200);
  await call(accept, rider, {}, 409);
  await change(rider, "PICKED_UP");
  await until("status", "PICKED_UP");
  await ping(rider, { ...near, lat: near.lat + 0.001 });
  const before = await until("location", "PICKED_UP");
  await ping(rider, delivery);
  const after = await until("location", "PICKED_UP");
  assert.ok(before.eta_seconds > after.eta_seconds && after.eta_seconds > 0);
  await change(rider, "DELIVERED");
  const final = await until("status", "DELIVERED");
  assert.equal(final.eta_seconds, 0);
  assert.equal(final.location, null);
  result.events = seen;
  result.checks.push(
    "nearest offer, duplicate acceptance rejected, SSE movement and decreasing ETA through delivery",
  );
} finally {
  await reader.cancel();
}
const got = await call(path, owner);
assert.equal(got.status, "DELIVERED");
assert.equal(got.rider_id, rider.id);
const ask = (who, question, expected) =>
  call("/api/support/ask", who, { order_id: a.id, question }, expected);
const where = "where is my order?";
for (let i = 0; i < 10; i++) await ask(other, where, 403);
await ask(other, where, 429);
result.checks.push("actor-specific support limit with Retry-After");
result.support = [];
for (const q of [where, "why is it late?"]) {
  const answer = await ask(owner, q);
  assert.equal(answer.order_status, got.status);
  assert.equal(answer.eta_seconds, 0);
  assert.equal(answer.delay_reason, "ON_TIME");
  assert.match(answer.answer, /delivered/i);
  result.support.push({ question: q, ...answer });
}
result.checks.push("support answers match final order and delay class");
result.finishedAt = new Date().toISOString();
const json = JSON.stringify(result, null, 2) + "\n";
console.log(json);
if (process.argv[2]) await writeFile(process.argv[2], json);
