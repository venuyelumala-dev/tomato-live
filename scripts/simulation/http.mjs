import { request as http } from "node:http";
import { request as https } from "node:https";
import { createHmac, randomUUID } from "node:crypto";
import assert from "node:assert/strict";

// No redirects or automatic retries. Count failures, rather than masking slow calls.
const base = new URL(
  process.env.SIM_BASE_URL || "http://127.0.0.1:" + (process.env.PORT || 3000),
);
if (
  base.protocol !== "https:" &&
  !(
    base.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)
  )
)
  throw Error("Use HTTPS for remote evaluation");
const send = base.protocol === "https:" ? https : http;
export const stats = {};
export const errors = [];
export function record(err) {
  errors.push(String(err.message ?? err).slice(0, 180));
}
export function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) =>
    sorted.length ? Math.round(sorted[Math.ceil(sorted.length * p) - 1]) : null;
  return {
    n: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
  };
}

export async function api(route, path, user, body, extra = {}, expected = 200) {
  const t = performance.now();
  const stat = (stats[route] ??= { samples: [], failures: 0 });
  try {
    const headers = { ...extra };
    if (user) headers.authorization = "Bearer " + user.token;
    const data = body === undefined ? undefined : JSON.stringify(body);
    if (data !== undefined) headers["Content-Type"] = "application/json";
    return await new Promise((resolve, reject) => {
      const req = send(
        new URL("/api/" + path, base),
        {
          method: data === undefined ? "GET" : "POST",
          headers,
          signal: AbortSignal.timeout(10000),
        },
        (res) => {
          let raw = "";
          res.on("error", reject);
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            raw += chunk;
          });
          res.on("end", () => {
            if (res.statusCode !== expected)
              return reject(
                Error(
                  route + " HTTP " + res.statusCode + " expected " + expected,
                ),
              );
            try {
              resolve(JSON.parse(raw));
            } catch {
              reject(Error(route + " invalid JSON"));
            }
          });
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  } catch (err) {
    stat.failures++;
    throw err;
  } finally {
    stat.samples.push(performance.now() - t);
  }
}

export function pay(order_id, amount) {
  const body = {
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id, amount },
  };
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", process.env.WEBHOOK_SECRET)
    .update(t + "." + JSON.stringify(body))
    .digest("hex");
  return api("payment", "payments/webhook", null, body, {
    "X-Signature": "t=" + t + ",v1=" + signature,
  });
}
export async function status(order, actor, value) {
  const result = await api(
    value,
    "orders/" + order.id + "/status",
    actor,
    { status: value },
    {},
    201,
  );
  assert.equal(result.status, value);
  assert.equal(result.id, order.id);
  return result;
}
