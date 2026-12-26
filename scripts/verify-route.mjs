import { writeFile } from "node:fs/promises";
import { runJourney } from "../public/journey.mjs";

const origin = new URL(
  process.env.SIM_BASE_URL || "http://127.0.0.1:" + (process.env.PORT || 3000),
).origin;
if (
  !origin.startsWith("https://") &&
  !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)
)
  throw Error("Use HTTPS for remote verification");
const checkedAt = new Date().toISOString();
const result = await runJourney(origin);
const json = JSON.stringify({ origin, checkedAt, ...result }, null, 2) + "\n";
if (process.argv[2]) await writeFile(process.argv[2], json);
console.log(json);
