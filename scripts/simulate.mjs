// All simulated traffic goes through the public HTTP contract.
// An optional, read-only SQL reconciliation runs only after the timed workload.
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import {
  api,
  pay,
  status,
  stats,
  errors,
  record,
  percentiles,
} from "./simulation/http.mjs";

const { values: opts } = parseArgs({
  options: {
    orders: { type: "string", default: "200" },
    riders: { type: "string", default: "100" },
    duration: { type: "string", default: "120" },
    "poll-ms": { type: "string", default: "2000" },
    "wave-span": { type: "string", default: "0.94" },
    "origin-lat": { type: "string", default: "17.38" },
    "origin-lng": { type: "string", default: "78.48" },
    out: { type: "string" },
    "audit-db": { type: "boolean" },
  },
});
const count = +opts.orders,
  fleet = +opts.riders,
  duration = +opts.duration * 1000,
  poll = +opts["poll-ms"],
  waveSpan = +opts["wave-span"],
  originLat = +opts["origin-lat"],
  originLng = +opts["origin-lng"];
assert.ok(
  [count, fleet, duration, poll].every((v) => Number.isSafeInteger(v) && v > 0),
);
assert.ok(duration >= 10000 && poll >= 250 && count <= 2000 && fleet <= 1000);
assert.ok(Number.isFinite(waveSpan) && waveSpan > 0 && waveSpan < 1);
assert.ok(
  Number.isFinite(originLat) &&
    Number.isFinite(originLng) &&
    Math.abs(originLat) <= 80 &&
    Math.abs(originLng) <= 175,
);
assert.ok(process.env.WEBHOOK_SECRET, "Set WEBHOOK_SECRET for signed payments");
const runId = randomUUID();
const riders = [],
  customers = [],
  orders = new Map();
const restaurants = Math.min(20, fleet, count);
const groups = (n, i) =>
  Math.floor(n / restaurants) + Number(i < n % restaurants);
// Keep the small city grid repeatable. Use a dedicated stack without other riders.
for (let i = 0; i < restaurants; i++) {
  const near = {
    lat: originLat + Math.floor(i / 5) * 0.004,
    lng: originLng + (i % 5) * 0.004,
  };
  const actors = await api(
    "actors",
    "eval/actors",
    null,
    {
      near,
      rider_capacity: 2,
      riders: groups(fleet, i),
      restaurants: 1,
      customers: groups(count, i),
    },
    {},
    201,
  );
  for (const actor of actors.riders) {
    assert.equal(actor.capacity, 2);
    riders.push({ actor, near, index: riders.length, active: [], pings: 0 });
  }
  for (const customer of actors.customers)
    customers.push({ customer, restaurant: actors.restaurants[0], near });
}
assert.equal(new Set(riders.map((r) => r.actor.id)).size, fleet);
assert.equal(customers.length, count);
// Mix restaurants across each wave of orders.
customers.sort((a, b) => a.near.lat - b.near.lat || a.near.lng - b.near.lng);
function position(rider, tick) {
  const order = rider.active[0];
  if (order) return order.picked ? order.delivery : order.near;
  const angle = rider.index * 2.4 + tick * 0.35;
  return {
    lat: rider.near.lat + 0.0007 * Math.cos(angle),
    lng: rider.near.lng + 0.0007 * Math.sin(angle),
  };
}
async function ping(rider, tick) {
  await api(
    "location",
    "riders/" + rider.actor.id + "/location",
    rider.actor,
    position(rider, tick),
  );
}
async function pool(items, fn) {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: 12 }, async () => {
      for (const item of queue) await fn(item);
    }),
  );
}
await pool(riders, (r) => ping(r, 0));
const startedAt = new Date().toISOString(),
  start = performance.now();
const now = () => performance.now() - start;
const until = async (t) => {
  while (now() < t) await sleep(Math.ceil(t - now()));
};
const assigned = new Set();
let duplicateAccepts = 0,
  overCapacity = 0,
  peak = 0,
  delivered = 0;
const timings = [];
const tracked = async (fn) => {
  try {
    await fn();
  } catch (err) {
    record(err);
  }
};

async function checkout(index, account) {
  const { customer, restaurant, near } = account;
  const delivery = {
    lat: near.lat + 0.0004 * Math.sin(index),
    lng: near.lng + 0.0004 * Math.cos(index),
  };
  const total = 500 + index;
  const result = await api(
    "create",
    "orders",
    customer,
    { restaurant_id: restaurant.id, total, delivery },
    { "Idempotency-Key": runId + "-" + index },
    201,
  );
  assert.ok(result.id && !orders.has(result.id), "Duplicate order ID");
  assert.equal(result.total, total);
  assert.equal(result.status, "PLACED");
  const order = {
    created: now(),
    id: result.id,
    near,
    delivery,
    customer,
    index,
  };
  orders.set(order.id, order);
  await pay(order.id, total);
  await status(order, restaurant, "ACCEPTED");
  order.sentReady = now();
  await status(order, restaurant, "READY");
  order.ready = now();
}

async function collect(rider) {
  const { actor, active } = rider,
    path = "riders/" + actor.id + "/offers";
  const { offers } = await api("poll", path, actor);
  assert.ok(Array.isArray(offers));
  const observed = now();
  for (const { offer_id, order_id } of offers) {
    const order = orders.get(order_id);
    assert.ok(
      order && offer_id,
      "Foreign or malformed offer. Use isolated stores.",
    );
    const answer = await api(
      "accept",
      path + "/" + offer_id + "/accept",
      actor,
      {},
    );
    const elapsed = now();
    assert.equal(answer.order_id, order_id);
    assert.equal(answer.rider_id, actor.id);
    if (assigned.has(order_id)) {
      duplicateAccepts++;
      continue;
    }
    assigned.add(order_id);
    order.rider = actor.id;
    order.accepted = elapsed;
    active.push(order);
    peak = Math.max(peak, active.length);
    if (active.length > actor.capacity) overCapacity++;
    timings.push({
      order: order.index,
      rider: rider.index,
      readyRequestMs: order.sentReady,
      offerSeenMs: observed,
      acceptedMs: elapsed,
    });
  }
}

async function move(rider, tick) {
  const order = rider.active[0];
  const sent = now();
  await ping(rider, tick);
  if (sent < duration) rider.pings++;
  if (!order) return;
  // A pickup and a drop each require a separate movement update.
  const result = await status(
    order,
    rider.actor,
    order.picked ? "DELIVERED" : "PICKED_UP",
  );
  assert.equal(result.rider_id, rider.actor.id);
  if (!order.picked) {
    order.picked = true;
    return;
  }
  order.delivered = now();
  delivered++;
  rider.active.shift();
}

// Serialize events for a single rider, never across the fleet. Fixed-rate
// scheduling exposes missed pings and client polling latency under load.
async function drive(rider) {
  let tick = 1,
    nextMove = ((rider.index + 0.5) * 4500) / fleet,
    nextPoll = ((rider.index + 0.5) * poll) / fleet;
  while (Math.min(nextMove, nextPoll) < duration) {
    const moveNow = nextMove <= nextPoll;
    await until(moveNow ? nextMove : nextPoll);
    if (now() >= duration) break;
    if (moveNow) {
      await tracked(() => move(rider, tick++));
      nextMove += 5000;
    } else {
      await tracked(() => collect(rider));
      nextPoll += poll;
    }
  }
  // Drain only previously accepted trips. No late polling or new offers.
  await until(duration);
  while (rider.active.length && nextMove < duration + 25000) {
    await until(nextMove);
    await tracked(() => move(rider, tick++));
    nextMove += 5000;
  }
}
const progress = setInterval(
  () =>
    console.log(Math.round(now() / 1000) + "s", {
      created: orders.size,
      assigned: assigned.size,
      delivered,
      errors: errors.length,
    }),
  15000,
);
// Keep a configurable tail for offer discovery and acceptance after the last wave.
const waves = Math.ceil(count / 10);
const accounts = [...customers];
for (let i = accounts.length - 1; i > 0; i--) {
  const j = (i * 73 + 41) % (i + 1);
  [accounts[i], accounts[j]] = [accounts[j], accounts[i]];
}
const launches = accounts.map(async (account, index) => {
  await until(
    (duration * waveSpan * Math.floor(index / 10)) / Math.max(1, waves - 1),
  );
  await tracked(() => checkout(index, account));
});
await Promise.all([...launches, ...riders.map(drive)]);
clearInterval(progress);
const drainMs = Math.round(now() - duration);
let verified = 0;
await pool([...orders.values()], (order) =>
  tracked(async () => {
    const got = await api("read", "orders/" + order.id, order.customer);
    assert.equal(got.id, order.id);
    assert.equal(got.status, "DELIVERED");
    assert.equal(got.rider_id, order.rider);
    verified++;
  }),
);
const onTime = timings.filter((t) => t.acceptedMs < duration).length;
const ready = [...orders.values()].filter((o) => o.ready < duration).length;
const result = {
  runId,
  startedAt,
  options: {
    orders: count,
    riders: fleet,
    capacity: 2,
    restaurants,
    durationMs: duration,
    pollMs: poll,
    waveSpan,
    origin: { lat: originLat, lng: originLng },
  },
  withinWindow: {
    created: [...orders.values()].filter((o) => o.created < duration).length,
    ready,
    accepted: onTime,
    delivered: [...orders.values()].filter((o) => o.delivered < duration)
      .length,
    lastAcceptanceMs: Math.ceil(
      Math.max(0, ...timings.map((t) => t.acceptedMs)),
    ),
    pings: riders.reduce((s, r) => s + r.pings, 0),
    minPingsPerRider: Math.min(...riders.map((r) => r.pings)),
  },
  afterDrain: { drainMs, delivered, verified },
  safety: { duplicateAccepts, overCapacity, peak },
  readyRequestToOfferSeenMs: percentiles(
    timings.map((t) => t.offerSeenMs - t.readyRequestMs),
  ),
  readyRequestToAcceptanceMs: percentiles(
    timings.map((t) => t.acceptedMs - t.readyRequestMs),
  ),
  requests: Object.fromEntries(
    Object.entries(stats).map(([k, v]) => [
      k,
      { ...percentiles(v.samples), failures: v.failures },
    ]),
  ),
  errorCount: errors.length,
  firstErrors: errors.slice(0, 5),
};
if (opts["audit-db"]) {
  const { audit } = await import("./simulation/audit.mjs");
  result.database = await audit([...orders.values()], riders);
}
result.pass =
  ready === count &&
  onTime === count &&
  verified === count &&
  !errors.length &&
  !duplicateAccepts &&
  !overCapacity &&
  result.withinWindow.minPingsPerRider >= Math.floor(duration / 5000) &&
  (!opts["audit-db"] || result.database.pass);
console.log(JSON.stringify(result, null, 2));
if (opts.out)
  await writeFile(
    opts.out,
    JSON.stringify(
      {
        ...result,
        timings: timings.map((t) =>
          Object.fromEntries(
            Object.entries(t).map(([k, v]) => [k, Math.round(v)]),
          ),
        ),
      },
      null,
      2,
    ) + "\n",
  );
if (!result.pass) process.exitCode = 1;
