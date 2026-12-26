import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { call } from "./util/http.mjs";

test("Swagger documents required success bodies, auth, streaming and JSON errors", async () => {
  const doc = await (
    await fetch("http://127.0.0.1:" + process.env.PORT + "/docs-json")
  ).json();
  const { schemas } = doc.components;
  const operations = [
    ["eval/actors", "post", 201],
    ["orders", "post", 201],
    ["orders/{id}", "get", 200],
    ["orders/{id}/status", "post", 201],
    ["orders/{id}/track", "get", 200],
    ["riders/{id}/location", "post", 200],
    ["riders/{id}/offers", "get", 200],
    ["riders/{id}/offers/{offerId}/accept", "post", 200],
    ["riders/{id}/capacity", "get", 200],
    ["payments/webhook", "post", 200],
    ["support/ask", "post", 201],
  ];
  for (const [path, method, status] of operations) {
    const op = doc.paths["/api/" + path][method];
    const media = path.endsWith("/track")
      ? "text/event-stream"
      : "application/json";
    assert.ok(op.responses[status].content[media].schema, path);
    assert.equal(
      op.responses.default.content["application/json"].schema.$ref,
      "#/components/schemas/ErrorEnvelope",
    );
    if (!["eval/actors", "payments/webhook"].includes(path))
      assert.ok(
        op.security?.some((s) => "bearer" in s),
        path,
      );
  }

  // Try the documented defaults, then compare the public response fields
  // to real HTTP results. Never log bearer tokens on failure.
  const example = (name) =>
    Object.fromEntries(
      Object.entries(schemas[name].properties).map(([k, v]) => [
        k,
        v.$ref ? example(v.$ref.split("/").at(-1)) : v.example,
      ]),
    );
  const actors = await call("eval/actors", example("Actors"));
  const matches = (value, name) =>
    assert.deepEqual(
      Object.keys(value).sort(),
      [...schemas[name].required].sort(),
    );
  matches(actors, "ActorSessions");
  matches(actors.riders[0], "SessionRider");
  matches(actors.customers[0], "SessionActor");
  const create = {
    restaurant_id: actors.restaurants[0].id,
    delivery: example("Point"),
    total: schemas.CreateOrder.properties.total.example,
  };
  const order = await call("orders", create, actors.customers[0], {
    "Idempotency-Key": randomUUID(),
  });
  matches(order, "OrderResponse");
  const rejection = await call(
    "orders/" + order.id + "/status",
    { status: "ACCEPTED" },
    actors.restaurants[0],
    {},
    409,
  );
  matches(rejection, "ErrorEnvelope");
  matches(rejection.error, "ErrorDetail");
});
