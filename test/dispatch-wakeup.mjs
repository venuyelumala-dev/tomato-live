import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { DispatchWorker } from "../dist/dispatch.js";
import {
  scenario,
  offers,
  waitFor,
  acceptPath,
  request,
} from "./util/http.mjs";

test("READY wakes an idle poll and coalesces commits during a queue read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads = [];
  const worker = new DispatchWorker({
    sql: () => new Promise((resolve) => reads.push(resolve)),
  });
  const tick = async (ms) => {
    await setImmediate();
    t.mock.timers.tick(ms);
  };
  worker.onApplicationBootstrap();
  await tick(0);
  assert.equal(reads.length, 1);
  for (let i = 0; i < 20; i++) worker.notifyReady();
  await tick(250);
  assert.equal(reads.length, 1, "never overlap an in-flight poll");
  reads[0]([]);
  await tick(0);
  assert.equal(reads.length, 2, "a commit during a read is remembered");
  reads[1]([]);
  await tick(10);
  assert.equal(reads.length, 2);
  worker.notifyReady();
  worker.notifyReady();
  assert.equal(reads.length, 2, "dispatch stays outside the request");
  await tick(0);
  assert.equal(reads.length, 3);
  reads[2]([]);
  await tick(199);
  assert.equal(reads.length, 3);
  await tick(1);
  assert.equal(reads.length, 4, "fallback still polls without a signal");
  reads[3]([]);
  await worker.beforeApplicationShutdown();
  worker.notifyReady();
  await tick(1000);
  assert.equal(reads.length, 4);
});

test("an acceptance blocked on the queue lock rechecks expiry after release", async (t) => {
  const db = new PrismaClient();
  t.after(() => db.$disconnect());
  const {
    drivers: [rider],
    ping,
    ready,
  } = await scenario(-36, 1);
  await ping(rider);
  const id = await ready();
  const offer = await waitFor(async () => (await offers(rider))[0]);
  let accepting;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT order_id FROM "DispatchJob" WHERE order_id = ${id} FOR UPDATE`;
    accepting = request(acceptPath(rider, offer), {}, rider);
    await waitFor(async () => {
      const [row] = await tx.$queryRaw`
        SELECT EXISTS (SELECT FROM pg_stat_activity
          WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
      return row.blocked;
    }, 3000);
    await tx.offer.update({
      where: { offer_id: offer.offer_id },
      data: { expires_at: new Date(0) },
    });
  });
  assert.equal((await accepting).status, 409);
  assert.equal(
    (await db.order.findUniqueOrThrow({ where: { id } })).rider_id,
    null,
  );
  assert.equal(await db.dispatchJob.count({ where: { order_id: id } }), 1);
});
