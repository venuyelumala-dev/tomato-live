import { check, demoSession, pause } from "./demo.mjs";

// Use only the same public endpoints as a demo client. Keep bearer tokens,
// payment tickets, addresses and raw responses out of the downloadable trace.
export async function runRace(origin, report = () => {}) {
  const checkedAt = new Date().toISOString();
  const {
    customer,
    restaurant,
    rider,
    ticket,
    near,
    change,
    ride,
    request,
    send,
  } = await demoSession(origin);
  check(rider.capacity === 2, "A two-slot demo rider is required");
  const read = (id, path = "") =>
    request("orders/" + id + path, customer.token);
  const snapshots = [];
  async function measure(stage, pending, active) {
    const load = await ride("capacity");
    check(
      load.consistent &&
        load.capacity === rider.capacity &&
        load.used === pending + active &&
        load.free === rider.capacity - load.used &&
        load.pending === pending &&
        load.active === active,
      "Slot counts did not reconcile at " + stage,
    );
    const sample = {
      stage,
      pending: load.pending,
      active: load.active,
      used: load.used,
      free: load.free,
    };
    snapshots.push(sample);
    report("capacity", sample);
  }

  // Launch two copies of each checkout with one key per distinct order.
  const checkouts = await Promise.all(
    Array.from({ length: 3 }, () => {
      const headers = { "Idempotency-Key": crypto.randomUUID() };
      const body = {
        restaurant_id: restaurant.id,
        total: 29900,
        delivery: near,
      };
      const create = () => request("orders", customer.token, body, headers);
      return Promise.all([create(), create()]);
    }),
  );
  const ids = checkouts.map(([a, b]) => {
    check(a.id && a.id === b.id, "A retry created a second order");
    return a.id;
  });
  check(new Set(ids).size === 3, "Distinct checkouts shared an order");
  const checkout = { requests: checkouts.flat().length, orders: ids.length };
  report("checkout", checkout);
  await Promise.all(
    ids.map(async (id) => {
      await request("demo/orders/" + id + "/pay", ticket, {});
      await change(id, restaurant, "ACCEPTED");
      const ready = await change(id, restaurant, "READY");
      check(
        ready.paid_at && ready.status === "READY",
        "Order did not reach READY",
      );
    }),
  );

  async function waitForOffers(count) {
    const until = Date.now() + 15000;
    do {
      const { offers } = await ride("offers");
      check(
        offers.length <= count && offers.every((o) => ids.includes(o.order_id)),
        "Unexpected offer or excess reservation",
      );
      if (offers.length === count) return offers;
      await pause(300);
    } while (Date.now() < until);
    throw Error("Timed out waiting for the dispatch worker");
  }

  await ride("location", near);
  const [first, second] = await waitForOffers(2);
  check(first.order_id !== second.order_id, "Duplicate pending order");
  const waiting = ids.find(
    (id) => id !== first.order_id && id !== second.order_id,
  );
  await measure("Two offers", 2, 0);
  const accept = (offer) => "offers/" + offer.offer_id + "/accept";
  const responses = await Promise.all(
    Array.from({ length: 6 }, async (_, i) => {
      const response = await send(
        "riders/" + rider.id + "/" + accept(first),
        rider.token,
        {},
      );
      const data = await response.json();
      const valid =
        response.status === 200
          ? data.order_id === first.order_id &&
            data.rider_id === rider.id &&
            data.offer_id === first.offer_id
          : response.status === 409 && data.error?.code === "CONFLICT";
      const result = { request: i + 1, status: response.status };
      report("response", result);
      check(valid, "Unexpected acceptance response HTTP " + response.status);
      return result;
    }),
  );
  check(
    responses.filter((r) => r.status === 200).length === 1,
    "Expected a single winning acceptance",
  );
  await measure("One accepted", 1, 1);
  await ride(accept(second), {});
  await measure("Both active", 0, 2);
  const queued = await read(waiting);
  check(
    queued.status === "READY" &&
      queued.rider_id === null &&
      (await read(waiting, "/dispatch")).attempts.length === 0,
    "Third order bypassed capacity",
  );
  report("waiting");

  const deliver = async (id) => {
    await change(id, rider, "PICKED_UP");
    await change(id, rider, "DELIVERED");
  };
  await deliver(first.order_id);
  const [next] = await waitForOffers(1);
  check(next.order_id === waiting, "Released slot went to an unexpected order");
  await measure("Slot reused", 1, 1);
  await ride(accept(next), {});
  await measure("Third accepted", 0, 2);
  await Promise.all([deliver(second.order_id), deliver(waiting)]);
  await measure("All delivered", 0, 0);
  const receipts = await Promise.all(
    ids.map(async (id) => {
      const [order, receipt] = await Promise.all([
        read(id),
        read(id, "/dispatch"),
      ]);
      const [attempt] = receipt.attempts;
      check(
        order.id === id &&
          order.rider_id === rider.id &&
          order.status === "DELIVERED" &&
          receipt.order_id === id &&
          receipt.attempts.length === 1 &&
          attempt.state === "ACCEPTED",
        "Could not verify one assignment per delivery",
      );
      return {
        order_id: id,
        status: order.status,
        accepted_at: attempt.accepted_at,
        wait_ms: attempt.wait_ms,
      };
    }),
  );
  return {
    checkedAt,
    checkout,
    capacity: rider.capacity,
    responses,
    snapshots,
    receipts,
  };
}
