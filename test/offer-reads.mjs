import test from "node:test";
import assert from "node:assert/strict";
import { Riders } from "../dist/riders.js";

test("concurrent polls share bounded reads without mixing riders or caching a result", async () => {
  const batches = [];
  const sql = async (strings, ids) => {
    batches.push(ids);
    return ids.map((id) => ({
      rider_id: id,
      offer_id: "offer-" + id,
      order_id: "order-" + id,
    }));
  };
  sql.array = (values) => values;
  const riders = new Riders({ sql });
  const poll = (id) => riders.offers({ role: "RIDER", id }, id);
  const ids = Array.from({ length: 130 }, (_, i) => String(i));
  ids.unshift("1", "1");
  const results = await Promise.all(ids.map(poll));
  assert.deepEqual(
    batches.map((b) => b.length),
    [128, 2],
  );
  for (const [i, id] of ids.entries()) {
    assert.deepEqual(results[i], {
      offers: [{ offer_id: "offer-" + id, order_id: "order-" + id }],
    });
  }
  await poll("1");
  assert.deepEqual(batches[2], ["1"]);
});

test("a read started after acceptance cannot join an older in-flight poll", async () => {
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let calls = 0;
  const sql = () => {
    if (++calls > 1) return Promise.resolve([]);
    started.resolve();
    return pending.promise;
  };
  sql.array = (values) => values;
  const riders = new Riders({ sql });
  const rider = { role: "RIDER", id: "one" };
  const old = riders.offers(rider, rider.id);
  await started.promise;
  const fresh = riders.offers(rider, rider.id);
  pending.resolve([{ rider_id: "one", order_id: "o", offer_id: "f" }]);
  assert.equal((await old).offers.length, 1);
  assert.deepEqual(await fresh, { offers: [] });
});
