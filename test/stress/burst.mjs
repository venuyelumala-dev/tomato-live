// Optional dispatch-only stress check against a disposable stack.
// Seed READY rows and their queue entries together to isolate the worker
// from checkout. Use SQL for observation and HTTP for all rider actions.
import { PrismaClient } from "@prisma/client";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { scenario, call, acceptPath } from "../util/http.mjs";

const db = new PrismaClient();
let stopped = false;
let heartbeat;
async function parallel(items, fn) {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: 12 }, async () => {
      for (const item of queue) await fn(item);
    }),
  );
}

async function run() {
  const { drivers, customer, restaurant, near, ping } = await scenario(46, 100);
  const riders = new Map(
    drivers.map((r, i) => [r.id, { actor: r, offset: i * 0.0001 }]),
  );
  const refresh = () =>
    parallel([...riders.values()], (r) => ping(r.actor, r.offset));
  await refresh();
  let pingFailure;
  heartbeat = (async () => {
    while (!stopped) {
      await sleep(5000);
      if (!stopped) await refresh();
    }
  })().catch((err) => {
    pingFailure = err;
  });

  const orders = Array.from({ length: 300 }, () => ({
    id: randomUUID(),
    customer_id: customer.id,
    restaurant_id: restaurant.id,
    total: 500,
    delivery: near,
    key: randomUUID(),
    hash: "test",
    paid_at: new Date(),
    status: "READY",
  }));
  const ids = orders.map((o) => o.id);
  const since = Date.now();
  await db.$transaction([
    db.order.createMany({ data: orders }),
    db.dispatchJob.createMany({ data: ids.map((order_id) => ({ order_id })) }),
  ]);
  const assigned = new Set();
  let completed = 0;
  let firstOfferMs;
  while (assigned.size < ids.length) {
    if (pingFailure) throw pingFailure;
    assert.ok(
      Date.now() - since < 120000,
      "Dispatch burst exceeded two minutes",
    );
    const batch = await db.offer.findMany({
      where: { order_id: { in: ids }, state: "PENDING" },
      take: 24,
      orderBy: { expires_at: "asc" },
    });
    if (!batch.length) {
      await sleep(100);
      continue;
    }
    firstOfferMs ??= Date.now() - since;
    await parallel(batch, async (offer) => {
      const rider = riders.get(offer.rider_id).actor;
      await call(acceptPath(rider, offer), {}, rider, {}, 200);
      assert.ok(!assigned.has(offer.order_id), "Duplicate assignment");
      assigned.add(offer.order_id);
      // 100 riders * 2 slots. Complete the first 100 to make room for all 300.
      if (assigned.size <= 100) {
        for (const status of ["PICKED_UP", "DELIVERED"])
          await call("orders/" + offer.order_id + "/status", { status }, rider);
        completed++;
      }
    });
  }
  stopped = true;
  const elapsedMs = Date.now() - since;
  const rows = await db.order.findMany({
    where: { id: { in: ids } },
    include: { offers: true },
  });
  const load = new Map();
  assert.equal(rows.length, 300);
  for (const row of rows) {
    const accepted = row.offers.filter((o) => o.state === "ACCEPTED");
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].rider_id, row.rider_id);
    if (row.status !== "DELIVERED")
      load.set(row.rider_id, (load.get(row.rider_id) ?? 0) + 1);
  }
  const actors = await db.actor.findMany({
    where: { id: { in: [...riders.keys()] } },
  });
  for (const actor of actors) {
    assert.equal(actor.used, load.get(actor.id) ?? 0);
    assert.ok(actor.used <= actor.capacity);
  }
  assert.equal(completed, 100);
  assert.equal(
    await db.dispatchJob.count({ where: { order_id: { in: ids } } }),
    0,
  );
  console.log({
    riders: actors.length,
    assigned: assigned.size,
    completed,
    firstOfferMs,
    elapsedMs,
    maxActive: Math.max(...load.values()),
  });
}
try {
  await run();
} finally {
  stopped = true;
  await heartbeat;
  await db.$disconnect();
}
