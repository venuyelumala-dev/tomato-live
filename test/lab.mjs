import test from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { call, scenario } from "./util/http.mjs";
import { runRace } from "../public/race.mjs";
import { runJourney } from "../public/journey.mjs";

const origin = "http://127.0.0.1:" + process.env.PORT;

test("capacity is private and identifies a counter mismatch without changing it", async (t) => {
  const {
    drivers: [rider, other],
    customer,
    restaurant,
  } = await scenario(-40, 2);
  const path = "riders/" + rider.id + "/capacity";
  await call(path, null, null, {}, 401);
  for (const actor of [customer, restaurant, other])
    await call(path, null, actor, {}, 403);
  const read = () => call(path, null, rider, {}, 200);
  const empty = {
    capacity: 2,
    used: 0,
    pending: 0,
    active: 0,
    free: 2,
    consistent: true,
  };
  assert.deepEqual(await read(), empty);
  const db = new PrismaClient();
  t.after(() => db.$disconnect());
  const setUsed = (used) =>
    db.actor.update({ where: { id: rider.id }, data: { used } });
  try {
    // Rider has never pinged and is ineligible for real offers.
    await setUsed(1);
    assert.deepEqual(await read(), {
      ...empty,
      used: 1,
      free: 1,
      consistent: false,
    });
    assert.equal(
      (await db.actor.findUniqueOrThrow({ where: { id: rider.id } })).used,
      1,
    );
  } finally {
    await setUsed(0);
  }
});

test("live race reconciles retries, one winning accept and all three deliveries against SQL", async (t) => {
  const result = await runRace(origin);
  assert.deepEqual(result.checkout, { requests: 6, orders: 3 });
  assert.deepEqual(
    result.responses.map((r) => r.status).sort(),
    [200, 409, 409, 409, 409, 409],
  );
  assert.deepEqual(
    result.snapshots.map((s) => [s.pending, s.active, s.free]),
    [
      [2, 0, 0],
      [1, 1, 0],
      [0, 2, 0],
      [1, 1, 0],
      [0, 2, 0],
      [0, 0, 2],
    ],
  );
  const ids = result.receipts.map((r) => r.order_id);
  assert.equal(new Set(ids).size, 3);
  assert.doesNotMatch(
    JSON.stringify(result),
    /token|ticket|\blat\b|\blng\b|eyJ[A-Za-z0-9_-]+\./i,
  );
  const db = new PrismaClient();
  t.after(() => db.$disconnect());
  const orders = await db.order.findMany({
    where: { id: { in: ids } },
    include: { offers: true, rider: true },
  });
  assert.equal(orders.length, 3);
  assert.equal(new Set(orders.map((o) => o.rider_id)).size, 1);
  for (const order of orders) {
    assert.equal(order.status, "DELIVERED");
    assert.equal(order.rider.used, 0);
    assert.equal(order.offers.length, 1);
    assert.equal(order.offers[0].state, "ACCEPTED");
    assert.equal(order.offers[0].rider_id, order.rider_id);
  }
});

test(
  "handoff refreshes stop B on the same open stream before another GPS ping",
  { timeout: 30000 },
  async () => {
    const { tracking, delivered } = await runJourney(origin);
    assert.equal(delivered, 2);
    const [, arrival, handoff] = tracking;
    assert.equal(arrival.stops_before, 1);
    assert.equal(handoff.type, "status");
    assert.equal(handoff.status, "PICKED_UP");
    assert.equal(handoff.stops_before, 0);
    assert.equal(arrival.eta_seconds - handoff.eta_seconds, 60);
  },
);
