import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  call,
  request,
  payment,
  offers,
  waitFor,
  acceptPath,
  scenario,
} from "./util/http.mjs";
import { comparePressure } from "../dist/dispatch.js";
import { pair } from "../dist/routes.js";

test("pressure favors scarce pickups, with an age override and stable ties", () => {
  const item = (demand, supply, aged = false) => ({
    job: { aged },
    ids: Array(supply),
    demand,
  });
  const calm = item(1, 10),
    scarce = item(3, 2),
    acute = item(4, 1),
    old = item(1, 9, true),
    other = item(1, 1);
  assert.deepEqual([calm, scarce, acute, old, other].sort(comparePressure), [
    old,
    acute,
    scarce,
    calm,
    other,
  ]);
});

test("route planning rejects split kitchens, poor savings and backtracking", () => {
  const drop = (id, lat, lng = 0) => ({
    id,
    lat: 0,
    lng: 0,
    status: "READY",
    restaurant_id: "a",
    delivery: { lat, lng },
  });
  const a = drop("a", 0.01),
    b = drop("b", 0.02);
  assert.deepEqual(pair(b, a).order_ids, ["a", "b"]);
  assert.equal(pair(a, { ...b, restaurant_id: "b" }), null);
  assert.equal(pair(a, drop("back", -0.01)), null);
  assert.equal(pair(a, drop("tiny", 0.0001)), null);
  assert.equal(pair(a, drop("detour", 0.011, 0.009)), null);
});

test("one route wins under concurrent pickup, tracks private ETA, releases each slot once", async (t) => {
  const db = new PrismaClient();
  t.after(() => db.$disconnect());
  const {
    near,
    restaurant,
    customer,
    drivers: [rider, other],
    ping,
  } = await scenario(-36, 2);
  const route = "riders/" + rider.id + "/route";
  const ready = async (offset) => {
    const o = await call(
      "orders",
      {
        restaurant_id: restaurant.id,
        total: 500,
        delivery: { ...near, lat: near.lat + offset },
      },
      customer,
      { "Idempotency-Key": randomUUID() },
    );
    await payment(o.id);
    for (const status of ["ACCEPTED", "READY"])
      await call("orders/" + o.id + "/status", { status }, restaurant);
    return o.id;
  };
  const [a, b] = await Promise.all([ready(0.009), ready(0.021)]);
  await ping(rider);
  const pending = await waitFor(async () => {
    const list = await offers(rider);
    return list.length === 2 ? list : null;
  });
  await Promise.all(
    pending.map((o) => call(acceptPath(rider, o), {}, rider, {}, 200)),
  );
  const evidence = await call(
    "orders/" + a + "/dispatch",
    null,
    customer,
    {},
    200,
  );
  assert.equal(evidence.attempts[0].mode, "SURGE");
  assert.equal(evidence.attempts[0].rider_rank, 1);
  assert.ok(evidence.attempts[0].response_ms >= 0);
  await call("orders/" + a + "/dispatch", null, other, {}, 403);
  await call(route, null, other, {}, 403);
  await call(route, null, customer, {}, 403);
  const { proposal } = await call(route, null, rider, {}, 200);
  assert.deepEqual(proposal.order_ids, [a, b]);
  assert.ok(proposal.saved_m > 900 && proposal.detour_m <= 400);
  const pickup = route + "/pickup";
  await call(pickup, { order_ids: [a, a] }, rider, {}, 400);
  await call(pickup, { order_ids: [a, randomUUID()] }, rider, {}, 409);
  await call(pickup, { order_ids: [a, b] }, other, {}, 403);
  const attempts = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      request(pickup, { order_ids: i % 2 ? [a, b] : [b, a] }, rider),
    ),
  );
  assert.equal(attempts.filter((r) => r.status === 200).length, 1);
  assert.equal(attempts.filter((r) => r.status === 409).length, 9);
  const used = async () =>
    (await db.actor.findUniqueOrThrow({ where: { id: rider.id } })).used;
  assert.equal(await used(), 2);
  const snapshot = async () => {
    const res = await fetch(
      "http://127.0.0.1:" + process.env.PORT + "/api/orders/" + b + "/track",
      {
        headers: { authorization: "Bearer " + customer.token },
        signal: AbortSignal.timeout(5000),
      },
    );
    assert.equal(res.status, 200);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let raw = "";
    try {
      while (!raw.includes("\n\n")) raw += (await reader.read()).value;
    } finally {
      await reader.cancel();
    }
    return JSON.parse(raw.split("data: ")[1].split("\n")[0]);
  };
  const second = await snapshot();
  assert.equal(second.route_stop, 2);
  assert.equal(second.stops_before, 1);
  assert.ok(!JSON.stringify(second).includes(a));
  assert.ok(!JSON.stringify(second).includes(String(near.lat + 0.009)));
  const deliver = (id, expected = 201) =>
    call(
      "orders/" + id + "/status",
      { status: "DELIVERED" },
      rider,
      {},
      expected,
    );
  await deliver(b, 409);
  await deliver(a);
  assert.equal(await used(), 1);
  const next = await snapshot();
  assert.equal(next.stops_before, 0);
  assert.ok(second.eta_seconds >= next.eta_seconds + 59);
  await deliver(b);
  await deliver(b, 409);
  assert.equal(await used(), 0);
  assert.deepEqual((await call(route, null, rider, {}, 200)).stops, []);
});
