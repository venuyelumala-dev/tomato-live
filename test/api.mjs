import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
const base = "http://127.0.0.1:" + process.env.PORT;
async function call(path, data, user, headers = {}, expected = 201) {
  const res = await fetch(base + "/api/" + path, {
    method: data ? "POST" : "GET",
    body: data ? JSON.stringify(data) : undefined,
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + user?.token,
      ...headers,
    },
  });
  const json = await res.json();
  assert.equal(res.status, expected, JSON.stringify(json.error));
  if (expected >= 400) assert.ok(json.error.code);
  return json;
}
test("Day 1 HTTP contract", async (t) => {
  const near = { lat: 17, lng: 78 };
  const {
    customers: [c, other],
    restaurants: [r],
    riders: [driver],
  } = await call("eval/actors", {
    riders: 1,
    customers: 2,
    restaurants: 1,
    rider_capacity: 2,
    near,
  });
  assert.equal(driver.capacity, 2);
  const data = { restaurant_id: r.id, delivery: near, total: 500 };
  const key = { "Idempotency-Key": "one" };
  await call("orders", data, c, {}, 400);
  await call("orders", data, null, key, 401);
  await call("orders", data, r, key, 403);
  await call("orders", { ...data, total: -1 }, c, key, 400);
  const orders = await Promise.all(
    Array.from({ length: 50 }, () => call("orders", data, c, key)),
  );
  const { id } = orders[0];
  assert.ok(orders.every((o) => o.id === id && o.status === "PLACED"));
  await call("orders", { ...data, total: 501 }, c, key, 409);
  await call("orders/" + id, null, other, {}, 403);
  const status = (status, expected = 201, user = r, oid = id) =>
    call("orders/" + oid + "/status", { status }, user, {}, expected);
  await status("READY", 409);
  await status("ACCEPTED", 409);
  await status("ACCEPTED", 403, c);
  const event = randomUUID();
  function pay(
    expected,
    order_id = id,
    amount = 500,
    secret = process.env.WEBHOOK_SECRET,
    age = 0,
  ) {
    const body = {
      id: event,
      type: "payment.succeeded",
      data: { order_id, amount },
    };
    const ts = Math.floor(Date.now() / 1000) - age;
    const mac = createHmac("sha256", secret)
      .update(ts + "." + JSON.stringify(body))
      .digest("hex");
    return call(
      "payments/webhook",
      body,
      null,
      { "X-Signature": "t=" + ts + ",v1=" + mac },
      expected,
    );
  }
  await pay(401, id, 500, "wrong");
  await pay(401, id, 500, undefined, 301);
  await pay(409, id, 499);
  await pay(200);
  await pay(409);
  const second = await call("orders", data, other, key);
  await pay(409, second.id);
  await status("ACCEPTED", 409, r, second.id);
  await status("CANCELLED", 201, other, second.id);
  await status("ACCEPTED");
  await status("READY");
  await status("READY", 409);
  await status("CANCELLED", 409, c);
  assert.equal((await call("orders/" + id, null, c, {}, 200)).status, "READY");
  const db = new PrismaClient();
  t.after(() => db.$disconnect());
  assert.equal(await db.dispatchJob.count({ where: { order_id: id } }), 1);
});
