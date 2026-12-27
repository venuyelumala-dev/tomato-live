import test from "node:test";
import assert from "node:assert/strict";
import { SupportController } from "../dist/support.js";

const where = "where is my order?";
const why = "why is it late?";
function setup(t) {
  const saved = { fetch: globalThis.fetch, env: process.env };
  process.env = {
    ...process.env,
    GEMINI_API_KEY: "test-key",
    GEMINI_MODEL: "gemma-4-31b-it",
    GEMINI_FALLBACK_MODEL: "gemini-3.1-flash-lite",
  };
  t.after(() => {
    globalThis.fetch = saved.fetch;
    process.env = saved.env;
  });
  const order = { id: "private-id", status: "PLACED" };
  const tools = {
    getOrderStatus: async (id, actor) => {
      assert.equal(id, order.id);
      if (actor.id !== "owner") throw Error("forbidden");
      return { ...order };
    },
    getRiderLocation: async () => null,
    getOrderEta: async () => null,
    classifyDelay: () => "UNKNOWN",
  };
  const controller = new SupportController(tools, {
    supportRetryAfter: async () => 0,
  });
  const ask = (question, id = "owner") =>
    controller.ask({ id }, { question, order_id: order.id }, {});
  return { ask, order, controller };
}

const selection = (name, args = {}) =>
  Response.json({
    candidates: [
      {
        content: {
          parts: [
            { text: "Your order has been delivered." },
            { functionCall: { name, args } },
          ],
        },
      },
    ],
  });

test("503 uses a backup tool selection, re-reads authorized facts, then bypasses the unavailable primary", async (t) => {
  const { ask, order, controller } = setup(t);
  let primary = 0,
    backup = 0;
  globalThis.fetch = async (url, init) => {
    if (url.includes("/openai/")) {
      primary++;
      return new Response("", { status: 503 });
    }
    backup++;
    assert.equal(
      url,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent",
    );
    assert.equal(init.headers["x-goog-api-key"], "test-key");
    assert.ok(!init.body.includes(order.id));
    const body = JSON.parse(init.body);
    assert.equal(body.toolConfig.functionCallingConfig.mode, "ANY");
    assert.deepEqual(
      body.toolConfig.functionCallingConfig.allowedFunctionNames,
      [
        body.contents[0].parts[0].text === where
          ? "get_order_status"
          : "get_delay_reason",
      ],
    );
    order.status = "CANCELLED";
    return selection(
      body.contents[0].parts[0].text === where
        ? "get_order_status"
        : "get_delay_reason",
    );
  };
  await assert.rejects(ask(where, "outsider"), /forbidden/);
  assert.equal(primary + backup, 0);
  const first = await ask(where);
  assert.equal(first.answer_source, "gemini_tools");
  assert.equal(first.provider_model, "gemini-3.1-flash-lite");
  assert.equal(first.answer_mode, "tool_result");
  assert.deepEqual(first.provider_tools, ["get_order_status"]);
  assert.equal(first.answer, "Your order was cancelled.");
  const second = await ask(why);
  assert.deepEqual(second.provider_tools, ["get_delay_reason"]);
  assert.equal(second.delay_reason, "UNKNOWN");
  assert.equal(primary, 2);
  assert.equal(backup, 2);
  assert.ok(controller.retryPrimaryAt > Date.now());
  controller.retryPrimaryAt = Date.now() - 1;
  await ask(where);
  assert.equal(primary, 4);
});

test("unsafe or mismatched tool calls and an unavailable backup stay on the verified fallback", async (t) => {
  const { ask, controller } = setup(t);
  controller.retryPrimaryAt = Date.now() + 60000;
  for (const reply of [
    selection("get_delay_reason"),
    selection("get_order_status", { order_id: "other" }),
    selection("delete_order"),
    Response.json({ candidates: [] }),
    new Response("", { status: 429 }),
  ]) {
    globalThis.fetch = async () => reply;
    const actual = await ask(where);
    assert.equal(actual.answer_source, "verified_fallback");
    assert.equal(actual.provider_model, null);
    assert.equal(actual.order_status, "PLACED");
    assert.match(actual.answer, /placed/);
  }
});

test("no key means no external traffic and no model attribution", async (t) => {
  const { ask } = setup(t);
  delete process.env.GEMINI_API_KEY;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw Error("unexpected");
  };
  const answer = await ask(why);
  assert.equal(requests, 0);
  assert.equal(answer.answer_source, "verified_fallback");
  assert.deepEqual(answer.provider_tools, []);
});

test("a stalled backup retries once under the original deadline and uses fresh facts", async (t) => {
  const { ask, controller, order } = setup(t);
  controller.retryPrimaryAt = Date.now() + 60000;
  const budget = new AbortController();
  const first = new AbortController();
  const limits = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    limits.push(ms);
    return ms === 8000 ? budget.signal : first.signal;
  });
  const signals = [];
  globalThis.fetch = async (_, { signal }) => {
    signals.push(signal);
    if (signals.length === 1) {
      first.abort();
      signal.throwIfAborted();
    }
    order.status = "CANCELLED";
    return selection("get_delay_reason");
  };
  const answer = await ask(why);
  assert.deepEqual(limits, [8000, 2500]);
  assert.equal(signals.length, 2);
  assert.ok(signals[0].aborted);
  assert.equal(signals[1], budget.signal);
  assert.equal(answer.answer_source, "gemini_tools");
  assert.deepEqual(answer.provider_tools, ["get_delay_reason"]);
  assert.equal(answer.order_status, "CANCELLED");
});

test("backup retry is bounded and never retries unsafe output, quotas or a spent deadline", async (t) => {
  const { ask, controller } = setup(t);
  controller.retryPrimaryAt = Date.now() + 60000;
  for (const [reply, expected] of [
    [() => new Response("", { status: 503 }), 2],
    [() => new Response("", { status: 429 }), 1],
    [() => selection("get_order_status", { order_id: "another" }), 1],
  ]) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return reply();
    };
    const result = await ask(where);
    assert.equal(calls, expected);
    assert.equal(result.answer_source, "verified_fallback");
    assert.equal(result.provider_model, null);
  }
  const budget = new AbortController();
  let count = 0;
  globalThis.fetch = async (_, { signal }) => {
    count++;
    budget.abort();
    signal.throwIfAborted();
  };
  assert.equal(
    await controller.selectTool(
      where,
      "get_order_status",
      "test-key",
      budget.signal,
    ),
    null,
  );
  assert.equal(count, 1);
});

test("a moving rider invalidates old ETA wording even if the order is still picked up", async (t) => {
  const { ask, order, controller } = setup(t);
  order.status = "PICKED_UP";
  let eta = 600;
  controller.tools.getOrderEta = async () => eta;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1)
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "read",
                  type: "function",
                  function: { name: "get_order_eta", arguments: "{}" },
                },
              ],
            },
          },
        ],
      });
    eta = 60;
    return Response.json({
      choices: [
        {
          message: {
            content:
              "Your order is picked up. Estimated arrival in about 10 minutes.",
          },
        },
      ],
    });
  };
  const answer = await ask(where);
  assert.equal(calls, 2);
  assert.equal(answer.eta_seconds, 60);
  assert.equal(answer.answer, "Your order is picked up.");
  assert.equal(answer.answer_mode, "tool_result");
});
