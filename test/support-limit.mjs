import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { call, request } from "./util/http.mjs";

test("support budget is atomic and isolated by authenticated actor", async () => {
  const {
    customers: [customer, other],
  } = await call("eval/actors", {
    riders: 1,
    restaurants: 1,
    customers: 2,
    near: { lat: 37, lng: 10 },
    rider_capacity: 2,
  });
  const body = { order_id: randomUUID(), question: "where is my order?" };
  const responses = await Promise.all(
    Array.from({ length: 12 }, () => request("support/ask", body, customer)),
  );
  assert.equal(responses.filter((r) => r.status === 404).length, 10);
  assert.equal(
    responses.filter(
      (r) => r.status === 429 && r.json.error.code === "TOO_MANY_REQUESTS",
    ).length,
    2,
  );
  await call("support/ask", body, other, {}, 404);
});
