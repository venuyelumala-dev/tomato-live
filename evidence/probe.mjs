import { get } from "node:https";
import assert from "node:assert/strict";
const start = performance.now();
const rtt = [],
  app = [];
let reusedSockets = 0;
const target = "https://tomato-live-api-whcb.onrender.com/health";
await Promise.all(
  Array.from({ length: 24 }, async () => {
    for (let i = 0; i < 5; i++) {
      const before = performance.now();
      await new Promise((resolve, reject) => {
        const req = get(
          target,
          { signal: AbortSignal.timeout(10000) },
          (res) => {
            res.resume();
            res.on("error", reject);
            res.on("end", () => {
              assert.equal(res.statusCode, 200);
              const timing =
                res.headers["server-timing"]?.match(/app;dur=([\d.]+)/);
              assert.ok(timing);
              if (req.reusedSocket) reusedSockets++;
              app.push(Number(timing[1]));
              rtt.push(performance.now() - before);
              resolve();
            });
          },
        );
        req.on("error", reject);
      });
    }
  }),
);
const elapsedMs = Math.round(performance.now() - start);
const p50 = (list) =>
  Number(
    list.sort((a, b) => a - b)[Math.ceil(list.length * 0.5) - 1].toFixed(2),
  );
console.log(
  JSON.stringify({
    target,
    requests: rtt.length,
    concurrency: 24,
    reusedSockets,
    elapsedMs,
    requestsPerSecond: Math.round((1000 * rtt.length) / elapsedMs),
    medianRoundTripMs: p50(rtt),
    medianAppMs: p50(app),
  }),
);
