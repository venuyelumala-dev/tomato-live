import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { scenario, offers, waitFor, acceptPath, call } from "./util/http.mjs";
import { PrismaClient } from "@prisma/client";

test("30s expiry moves to next nearest, 60s silence excludes the closest rider", async (t) => {
  const db = new PrismaClient();
  t.after(() => db.$disconnect());
  const {
    drivers: [first, second, third],
    ready,
    ping,
    customer,
  } = await scenario(31, 3);
  await ping(third, 0.02);
  await ping(second, 0.01);
  await ping(first);
  const start = Date.now();
  const order = await ready();
  const original = await waitFor(async () => (await offers(first))[0]);
  assert.equal(original.order_id, order);
  await sleep(24500);
  assert.deepEqual(await offers(first), [original]);
  const next = await waitFor(async () => (await offers(second))[0], 12500);
  assert.equal(next.order_id, order);
  // Compare database timestamps so client scheduling jitter does not affect the test.
  const [oldOffer, newOffer] = await db.offer.findMany({
    where: { order_id: order },
    orderBy: { expires_at: "asc" },
  });
  assert.equal(oldOffer.state, "EXPIRED");
  assert.ok(newOffer.expires_at - oldOffer.expires_at >= 30000);
  assert.deepEqual(await offers(first), []);
  assert.deepEqual(await offers(third), []);
  await call(acceptPath(first, original), {}, first, {}, 409);
  await call(acceptPath(second, next), {}, second, {}, 200);
  assert.equal(
    (await call("orders/" + order, null, customer, {}, 200)).rider_id,
    second.id,
  );
  assert.equal(
    (await db.actor.findUniqueOrThrow({ where: { id: first.id } })).used,
    0,
  );

  // Subscribe midway through a fix's lifetime. SSE must clear the old ETA
  // even though Redis sends no movement event when the location expires.
  const response = await fetch(
    "http://127.0.0.1:" + process.env.PORT + "/api/orders/" + order + "/track",
    {
      headers: { Authorization: "Bearer " + customer.token },
      signal: AbortSignal.timeout(38000),
    },
  );
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  let buffer = "";
  const nextEvent = async () => {
    while (true) {
      while (!buffer.includes("\n\n")) {
        const { done, value } = await reader.read();
        assert.ok(!done);
        buffer += value;
      }
      const event = buffer.slice(0, buffer.indexOf("\n\n"));
      buffer = buffer.slice(event.length + 2);
      if (event.startsWith("event:"))
        return JSON.parse(event.split("data: ")[1]);
    }
  };
  assert.ok((await nextEvent()).location);
  await sleep(Math.max(0, start + 60500 - Date.now()));
  const offline = await nextEvent();
  assert.equal(offline.type, "location");
  assert.equal(offline.location, null);
  assert.equal(offline.eta_seconds, null);
  await ping(third, 0.02);
  const later = await ready();
  const fallback = await waitFor(async () => (await offers(third))[0]);
  assert.equal(fallback.order_id, later);
  await ping(first);
  const fresh = await ready();
  assert.equal(
    (await waitFor(async () => (await offers(first))[0])).order_id,
    fresh,
  );
  await call(acceptPath(first, original), {}, first, {}, 409);
  await call(acceptPath(first, (await offers(first))[0]), {}, first, {}, 200);
  await call(acceptPath(third, fallback), {}, third, {}, 200);
  await ping(second, 0.01);
  assert.ok((await nextEvent()).location);
});
