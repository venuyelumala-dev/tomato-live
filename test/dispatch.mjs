import test from "node:test";
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import {
  scenario,
  offers,
  waitFor,
  call,
  request,
  acceptPath,
} from "./util/http.mjs";

async function race(n, path, body, actor) {
  const responses = await Promise.all(
    Array.from({ length: n }, () => request(path, body, actor)),
  );
  assert.equal(responses.filter((r) => r.status < 300).length, 1);
  assert.equal(responses.filter((r) => r.status === 409).length, n - 1);
}

test("rider authentication, radius, fresh pings and deadline enforcement with a delayed worker", async (t) => {
  const db = new PrismaClient();
  t.after(() => db.$disconnect());
  const {
    drivers: [a, b],
    customer,
    near,
    ping,
    ready,
  } = await scenario(12, 2);
  const path = "riders/" + a.id + "/location";
  await call(path, near, null, {}, 401);
  await call(path, near, b, {}, 403);
  await call(path, near, customer, {}, 403);
  await call(path, { ...near, lat: 87 }, a, {}, 400);
  await call(path, { ...near, lng: 181 }, a, {}, 400);
  await call("riders/" + a.id + "/offers", null, b, {}, 403);
  await ping(b, 0.1); // > 11 km away
  const order_id = await ready();
  // Wait for a real unsuccessful search, then move a rider inside the radius.
  await waitFor(async () => {
    const job = await db.dispatchJob.findUniqueOrThrow({ where: { order_id } });
    return job.due > job.created_at;
  });
  assert.deepEqual(await offers(b), []);
  assert.deepEqual(await offers(a), []);
  await ping(a);
  const first = await waitFor(async () => (await offers(a))[0]);
  assert.equal(first.order_id, order_id);
  await call(acceptPath(a, first), {}, b, {}, 403);
  await call(acceptPath(b, first), {}, b, {}, 404);
  // Simulate an overdue offer before its queued expiry has executed.
  const past = new Date(0);
  await db.offer.update({
    where: { offer_id: first.offer_id },
    data: { expires_at: past },
  });
  await call(acceptPath(a, first), {}, a, {}, 409);
  assert.deepEqual(await offers(a), []);
  assert.equal(
    (await db.order.findUniqueOrThrow({ where: { id: order_id } })).rider_id,
    null,
  );
  await ping(b, 0.001);
  await db.dispatchJob.update({ where: { order_id }, data: { due: past } });
  const next = await waitFor(async () => (await offers(b))[0]);
  assert.equal(next.order_id, order_id);
  await call(acceptPath(b, next), {}, b, {}, 200);
});

test("20 READY orders contend for two slots, parallel acceptance and delivery each win once", async (t) => {
  const db = new PrismaClient();
  t.after(() => db.$disconnect());
  const {
    drivers: [a, ...rest],
    ready,
    ping,
    customer,
  } = await scenario(-22, 10);
  const used = async (rider) =>
    (await db.actor.findUniqueOrThrow({ where: { id: rider.id } })).used;
  const list = async (rider) =>
    (await offers(rider)).map((offer) => ({ rider, offer }));
  await ping(a);
  const ids = await Promise.all(Array.from({ length: 20 }, () => ready()));
  const filter = { order_id: { in: ids } };
  await waitFor(async () => {
    const jobs = await db.dispatchJob.findMany({ where: filter });
    return jobs.length === 20 && jobs.every((j) => j.due > j.created_at);
  });
  const pending = await offers(a);
  assert.equal(pending.length, 2);
  assert.equal(await db.offer.count({ where: filter }), 2);
  assert.equal(await used(a), 2);
  const [one, two] = pending;
  await Promise.all([
    race(20, acceptPath(a, one), {}, a),
    race(10, acceptPath(a, two), {}, a),
  ]);
  assert.equal(await used(a), 2);
  assert.deepEqual(await offers(a), []);
  const orderPath = "orders/" + one.order_id;
  assert.equal((await call(orderPath, null, customer, {}, 200)).rider_id, a.id);
  await call(orderPath + "/status", { status: "PICKED_UP" }, rest[0], {}, 403);
  await call(orderPath + "/status", { status: "PICKED_UP" }, a);
  await race(8, orderPath + "/status", { status: "DELIVERED" }, a);
  const replacement = await waitFor(async () => (await offers(a))[0]);
  assert.ok(!pending.some((x) => x.order_id === replacement.order_id));
  assert.equal(await used(a), 2);

  // All remaining orders must get exactly one rider, even with concurrent workers.
  await Promise.all(rest.map((r, i) => ping(r, (i + 1) * 0.001)));
  await waitFor(
    async () => (await db.offer.count({ where: filter })) === 20,
    15000,
  );
  const open = (await Promise.all([a, ...rest].map(list))).flat();
  assert.equal(open.length, 18);
  assert.equal(new Set(open.map((x) => x.offer.order_id)).size, 18);
  await Promise.all(
    open.map(({ rider, offer }) =>
      race(2, acceptPath(rider, offer), {}, rider),
    ),
  );
  assert.equal(await db.dispatchJob.count({ where: filter }), 0);
  const orders = await db.order.findMany({
    where: { id: { in: ids } },
    include: { offers: true },
  });
  assert.equal(orders.length, 20);
  for (const order of orders) {
    assert.equal(order.offers.length, 1);
    assert.equal(order.offers[0].state, "ACCEPTED");
    assert.equal(order.rider_id, order.offers[0].rider_id);
  }
  for (const rider of [a, ...rest]) {
    const active = orders.filter(
      (o) => o.rider_id === rider.id && o.status !== "DELIVERED",
    ).length;
    assert.ok(active <= rider.capacity);
    assert.equal(await used(rider), active);
  }
});
