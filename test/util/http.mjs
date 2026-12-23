import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
const base = "http://127.0.0.1:" + process.env.PORT;
export async function request(path, data, user, headers = {}) {
  const res = await fetch(base + "/api/" + path, {
    method: data ? "POST" : "GET",
    body: data ? JSON.stringify(data) : undefined,
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + user?.token,
      ...headers,
    },
  });
  return { status: res.status, json: await res.json() };
}
export async function call(path, data, user, headers = {}, expected = 201) {
  const { status, json } = await request(path, data, user, headers);

  assert.equal(status, expected, JSON.stringify(json.error));
  if (expected >= 400) assert.ok(json.error.code);
  return json;
}

export function payment(
  order_id,
  expected = 200,
  amount = 500,
  event = randomUUID(),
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

export async function scenario(lat, riders, rider_capacity = 2) {
  // Disjoint pickup areas allow concurrent runs without sharing test riders.
  const near = { lat, lng: Math.random() * 300 - 150 };
  const {
    customers: [customer],
    restaurants: [restaurant],
    riders: drivers,
  } = await call("eval/actors", {
    riders,
    rider_capacity,
    near,
    customers: 1,
    restaurants: 1,
  });
  async function ready() {
    const { id } = await call(
      "orders",
      { restaurant_id: restaurant.id, total: 500, delivery: near },
      customer,
      { "Idempotency-Key": randomUUID() },
    );
    await payment(id);
    await call("orders/" + id + "/status", { status: "ACCEPTED" }, restaurant);
    await call("orders/" + id + "/status", { status: "READY" }, restaurant);
    return id;
  }
  const ping = (rider, offset = 0) =>
    call(
      "riders/" + rider.id + "/location",
      { ...near, lat: near.lat + offset },
      rider,
      {},
      200,
    );
  return { near, customer, restaurant, drivers, ready, ping };
}
export async function offers(rider) {
  return (await call("riders/" + rider.id + "/offers", null, rider, {}, 200))
    .offers;
}
export const acceptPath = (rider, offer) =>
  "riders/" + rider.id + "/offers/" + offer.offer_id + "/accept";
export async function waitFor(probe, timeout = 8000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error("Condition did not become true in " + timeout + "ms: " + probe);
}
