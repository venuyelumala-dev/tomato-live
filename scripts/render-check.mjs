// Optional, one-shot deployment check. Never reachable from an HTTP request.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import Redis from "ioredis";

const run = promisify(execFile);
const env = process.env;
const origin = env.RENDER_EXTERNAL_URL;
const until = Number(env.RELEASE_CHECK_UNTIL);

async function check() {
  if (
    env.EVAL_ENABLED !== "true" ||
    !Number.isSafeInteger(until) ||
    until <= Date.now() ||
    until > Date.now() + 15 * 60_000 ||
    !env.REDIS_URL ||
    !env.WEBHOOK_SECRET ||
    !/^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(origin) ||
    origin !== "https://" + env.RENDER_EXTERNAL_HOSTNAME
  )
    return;

  // Let deployment health checks finish and public traffic switch over.
  await sleep(60_000);
  if (until <= Date.now()) return;
  const redis = new Redis(env.REDIS_URL, {
    retryStrategy: () => null,
    connectTimeout: 3000,
    commandTimeout: 5000,
  });
  redis.on("error", () => {});
  try {
    // A restart or another replica must not repeat this workload.
    const claimed = await redis.set(
      "tomato:release-check:" + until,
      "1",
      "EX",
      1800,
      "NX",
    );
    if (!claimed) return;
  } finally {
    redis.disconnect();
  }

  const options = {
    env: { SIM_BASE_URL: origin, WEBHOOK_SECRET: env.WEBHOOK_SECRET },
  };
  await run(process.execPath, ["scripts/preflight.mjs"], options);
  if (until <= Date.now()) return;
  const dir = await mkdtemp(join(tmpdir(), "tomato-check-"));
  const path = join(dir, "result.json");
  try {
    console.log("release-check starting", origin, env.RENDER_GIT_COMMIT);
    let exit = 0;
    try {
      await run(
        process.execPath,
        [
          "scripts/simulate.mjs",
          "--riders",
          "100",
          "--orders",
          "300",
          "--duration",
          "120",
          "--origin-lat",
          "21.3",
          "--origin-lng",
          "77.1",
          "--out",
          path,
        ],
        options,
      );
    } catch (err) {
      // A failed workload also writes a report. Preserve its exit status.
      exit = Number(err.code) || 1;
    }
    const result = JSON.parse(await readFile(path, "utf8"));
    const {
      runId,
      startedAt,
      withinWindow,
      afterDrain,
      safety,
      errorCount,
      pass,
    } = result;
    console.log(
      "release-check summary",
      JSON.stringify({
        runId,
        startedAt,
        withinWindow,
        afterDrain,
        safety,
        errorCount,
        pass,
        exit,
      }),
    );
    console.log("release-check requests", JSON.stringify(result.requests));
    process.exitCode = exit;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

check().catch(() => {
  // Never log child output or connection details on failure.
  console.error("release-check failed before a complete report was available");
  process.exitCode = 1;
});
