// One-shot readiness check. Never run inside the timed simulator.
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const base = new URL(
  process.env.SIM_BASE_URL || "https://tomato-live-api-whcb.onrender.com",
);
assert.ok(
  base.protocol === "https:" ||
    ["localhost", "127.0.0.1"].includes(base.hostname),
);
const started = Date.now();
const deadline = AbortSignal.timeout(90000);
async function get(path) {
  const res = await fetch(new URL(path, base), {
    signal: AbortSignal.any([deadline, AbortSignal.timeout(15000)]),
    redirect: "error",
    cache: "no-store",
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw Error(path + " HTTP " + res.status);
  }
  return res;
}

let attempts = 0;
while (true) {
  attempts++;
  try {
    assert.equal((await (await get("/health")).json()).ok, true);
    break;
  } catch (err) {
    if (deadline.aborted)
      throw Error("API failed readiness within 90 seconds", { cause: err });
    await sleep(3000, undefined, { signal: deadline });
  }
}
const healthMs = Date.now() - started;
assert.match(await (await get("/docs")).text(), /swagger-ui/i);
const { paths } = await (await get("/docs-json")).json();
for (const [route, method] of [
  ["eval/actors", "post"],
  ["orders", "post"],
  ["orders/{id}", "get"],
  ["orders/{id}/status", "post"],
  ["orders/{id}/track", "get"],
  ["riders/{id}/location", "post"],
  ["riders/{id}/offers", "get"],
  ["riders/{id}/offers/{offerId}/accept", "post"],
  ["payments/webhook", "post"],
  ["support/ask", "post"],
])
  assert.ok(paths["/api/" + route]?.[method], route);

console.log(
  JSON.stringify(
    {
      checkedAt: new Date().toISOString(),
      origin: base.origin,
      attempts,
      healthMs,
      swagger: true,
      requiredRoutes: 10,
      ready: true,
    },
    null,
    2,
  ),
);
