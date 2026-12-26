import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { call } from "./util/http.mjs";

test("storefront limits mock payment to the issued customer and restaurant", async () => {
  const a = await call("demo/session", {}),
    b = await call("demo/session", {});
  const create = (restaurant) =>
    call(
      "orders",
      { restaurant_id: restaurant.id, delivery: a.near, total: 29900 },
      a.customer,
      { "Idempotency-Key": randomUUID() },
    );
  const order = await create(a.restaurant);
  const pay = (id, token, code) =>
    call("demo/orders/" + id + "/pay", {}, { token }, {}, code);
  await pay(order.id, b.ticket, 401);
  await pay(order.id, a.customer.token, 401);
  await pay((await create(b.restaurant)).id, a.ticket, 401);
  const read = () => call("orders/" + order.id, null, a.customer, {}, 200);
  assert.equal((await read()).paid_at, null);
  await pay(order.id, a.ticket, 201);
  const paid = await read();
  assert.ok(paid.paid_at);
  await pay(order.id, a.ticket, 201);
  assert.equal((await read()).paid_at, paid.paid_at);
});
