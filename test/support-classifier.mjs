import test from "node:test";
import assert from "node:assert/strict";
import { SupportTools } from "../dist/support.js";
const tools = new SupportTools(null, null);
const now = Date.now();
test("completed orders are classified using elapsed time", () => {
  const onTime = {
    status: "DELIVERED",
    created_at: new Date(now - 20 * 60_000),
    updated_at: new Date(now),
  };
  const late = { ...onTime, created_at: new Date(now - 50 * 60_000) };
  assert.equal(tools.classifyDelay(onTime, false), "ON_TIME");
  assert.equal(tools.classifyDelay(late, false), "DELIVERY_DELAY");
  assert.equal(
    tools.classifyDelay({ ...late, status: "CANCELLED" }, false),
    "UNKNOWN",
  );
});
