// Public API check with real tool calls. Uses a new synthetic order and rider.
// Writes only sanitized evidence, even when the provider returns a fallback.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { api, pay, status } from "./simulation/http.mjs";

assert.ok(process.env.WEBHOOK_SECRET, "Set the evaluation webhook secret");
const startedAt = new Date().toISOString();
const near = { lat: 36.25, lng: Math.random() * 240 - 120 };
const {
  customers: [owner, other],
  restaurants: [shop],
  riders: [rider],
} = await api(
  "actors",
  "eval/actors",
  null,
  {
    near,
    riders: 1,
    restaurants: 1,
    customers: 2,
    rider_capacity: 2,
  },
  {},
  201,
);
const order = await api(
  "order",
  "orders",
  owner,
  {
    restaurant_id: shop.id,
    delivery: { ...near, lat: near.lat + 0.02 },
    total: 500,
  },
  { "Idempotency-Key": randomUUID() },
  201,
);
const route = "riders/" + rider.id;
const ping = () => api("location", route + "/location", rider, near);
const ask = (question, user = owner, expected = 201) =>
  api(
    "support",
    "support/ask",
    user,
    {
      order_id: order.id,
      question,
    },
    {},
    expected,
  );
const where = "where is my order?",
  why = "why is it late?";
const answers = [];
const check = async (question) => {
  const start = Date.now();
  const answer = await ask(question);
  const read = await api("order", "orders/" + order.id, owner);
  assert.equal(answer.order_status, read.status);
  assert.equal(read.status, "PICKED_UP");
  assert.equal(read.rider_id, rider.id);
  const {
    answer_source,
    provider_tools,
    provider_model,
    answer_mode,
    order_status,
    eta_seconds,
    delay_reason,
  } = answer;
  answers.push({
    question,
    elapsedMs: Date.now() - start,
    answer: answer.answer,
    answer_source,
    provider_model,
    provider_tools,
    answer_mode,
    order_status,
    eta_seconds,
    delay_reason,
  });
};
await ask(where, other, 403);
await pay(order.id, order.total);
await ping();
await status(order, shop, "ACCEPTED");
await status(order, shop, "READY");
let offer;
for (let n = 0; n < 25 && !offer; n++) {
  await sleep(250);
  offer = (await api("offers", route + "/offers", rider)).offers.find(
    (f) => f.order_id === order.id,
  );
}
assert.ok(offer, "Missing offer");
await api("accept", route + "/offers/" + offer.offer_id + "/accept", rider, {});
await status(order, rider, "PICKED_UP");
let silenceMs;
try {
  await ping();
  const lastPing = Date.now();
  await check(where);
  console.log(
    "First question answered. Waiting for the real 60-second rider TTL.",
  );
  await sleep(Math.max(0, 61500 - (Date.now() - lastPing)));
  silenceMs = Date.now() - lastPing;
  await check(why);
} finally {
  await ping();
  await status(order, rider, "DELIVERED");
}
const verified =
  answers.every(
    (a) =>
      a.answer_source === "gemini_tools" &&
      a.provider_model &&
      a.provider_tools?.length > 0,
  ) &&
  answers[0].eta_seconds > 0 &&
  answers[0].delay_reason === "UNKNOWN" &&
  /picked up/i.test(answers[0].answer) &&
  answers[1].eta_seconds === null &&
  answers[1].delay_reason === "RIDER_OFFLINE" &&
  /recent location/i.test(answers[1].answer);
const report = {
  startedAt,
  finishedAt: new Date().toISOString(),
  crossCustomerStatus: 403,
  silenceMs,
  answers,
  verified,
};
const json = JSON.stringify(report, null, 2) + "\n";
console.log(json);
if (process.argv[2]) await writeFile(process.argv[2], json);
assert.ok(
  verified,
  "Live support verification failed. Inspect model, tools and order facts.",
);
