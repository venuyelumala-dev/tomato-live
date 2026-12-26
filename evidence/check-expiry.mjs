import { api, pay, status } from "../scripts/simulation/http.mjs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { writeFile } from "node:fs/promises";

const near = { lat: 35.1, lng: Math.random() * 300 - 150 };
const {
  riders: [first, second, third],
  customers: [customer],
  restaurants: [shop],
} = await api(
  "actors",
  "eval/actors",
  null,
  { near, rider_capacity: 2, riders: 3, restaurants: 1, customers: 1 },
  {},
  201,
);
const path = (rider) => "riders/" + rider.id;
const ping = (rider, offset) =>
  api("location", path(rider) + "/location", rider, {
    ...near,
    lat: near.lat + offset,
  });
async function create() {
  const order = await api(
    "create",
    "orders",
    customer,
    { restaurant_id: shop.id, total: 500, delivery: near },
    { "Idempotency-Key": randomUUID() },
    201,
  );
  await pay(order.id, 500);
  await status(order, shop, "ACCEPTED");
  await status(order, shop, "READY");
  return order;
}
async function waitOffer(rider, order) {
  for (let i = 0; i < 15; i++) {
    const { offers } = await api("poll", path(rider) + "/offers", rider);
    const offer = offers.find((f) => f.order_id === order.id);
    if (offer) return offer;
    await sleep(250);
  }
  throw Error("Expected nearest online rider was not offered the order");
}
const accept = (rider, offer, expected = 200) =>
  api(
    "accept",
    path(rider) + "/offers/" + offer.offer_id + "/accept",
    rider,
    {},
    {},
    expected,
  );
async function finish(rider, order, offer) {
  await accept(rider, offer);
  await status(order, rider, "PICKED_UP");
  await status(order, rider, "DELIVERED");
  const got = await api("read", "orders/" + order.id, customer);
  assert.equal(got.status, "DELIVERED");
  assert.equal(got.rider_id, rider.id);
}
const result = {
  startedAt: new Date().toISOString(),
  target: process.env.SIM_BASE_URL,
};
await Promise.all([ping(first, 0), ping(second, 0.01), ping(third, 0.02)]);
const start = Date.now();
const one = await create();
const offer = await waitOffer(first, one);
result.nearestOffered = true;
const seen = Date.now();
await sleep(30500);
const replacement = await waitOffer(second, one);
result.replacementObservedAfterMs = Date.now() - seen;
await accept(first, offer, 409);
result.lateAccept = 409;
await finish(second, one, replacement);
result.secondNearestDelivered = true;
await sleep(Math.max(0, 61500 + start - Date.now()));
await ping(third, 0.02);
result.silenceMs = Date.now() - start;
const two = await create();
await finish(third, two, await waitOffer(third, two));
result.onlyRefreshedRiderDelivered = true;
console.log(JSON.stringify(result));
if (process.argv[2])
  await writeFile(process.argv[2], JSON.stringify(result, null, 2) + "\n");
