import test from "node:test";
import assert from "node:assert/strict";
import { SupportController } from "../dist/support.js";

test("model calls verified tools and cannot add an invented status", async () => {
  const controller = new SupportController(null);
  const oldFetch = globalThis.fetch,
    oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  const facts = {
    status: "READY",
    eta: 180,
    reason: "UNKNOWN",
    position: null,
  };
  const fallback = "Your order is ready. We are finding a rider.";
  let calls = 0;
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(
        url,
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      );
      assert.equal(init.headers.Authorization, "Bearer test-key");
      const body = JSON.parse(init.body);
      assert.equal(body.model, "gemma-4-31b-it");
      calls++;
      assert.equal(body.messages[0].role, "system");
      assert.ok(body.messages[0].content.includes(fallback));
      if (calls % 2) {
        assert.equal(body.tool_choice, "required");
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "t1",
                      type: "function",
                      function: { name: "get_order_status", arguments: "{}" },
                    },
                    {
                      id: "t2",
                      type: "function",
                      function: { name: "get_safe_answers", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
          }),
        };
      }
      assert.equal(body.tool_choice, "none");
      assert.ok(
        body.messages.some((m) => m.role === "tool" && m.content === '"READY"'),
      );
      assert.ok(
        body.messages.some(
          (m) => m.role === "tool" && m.content.includes(fallback),
        ),
      );
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content:
                  calls === 2
                    ? "Your order is delivered."
                    : fallback + " Estimated arrival in about 3 minutes.",
              },
            },
          ],
        }),
      };
    };
    assert.equal(
      await controller.modelAnswer("where is my order?", facts, fallback),
      fallback,
    );
    assert.equal(
      await controller.modelAnswer("where is my order?", facts, fallback),
      fallback + " Estimated arrival in about 3 minutes.",
    );
    assert.equal(calls, 4);
    globalThis.fetch = async () => ({ ok: false });
    assert.equal(
      await controller.modelAnswer("where is my order?", facts, fallback),
      fallback,
    );
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});

test("temporary provider failure retries once", async () => {
  const controller = new SupportController(null);
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  let calls = 0;
  try {
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 503 };
      if (calls === 2)
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  tool_calls: [
                    { id: "t1", function: { name: "get_order_status" } },
                  ],
                },
              },
            ],
          }),
        };
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: "Your order is ready." } }],
        }),
      };
    };
    const answer = await controller.modelAnswer(
      "where is my order?",
      { status: "READY", eta: null, reason: "UNKNOWN", position: null },
      "Your order is ready.",
    );
    assert.equal(answer, "Your order is ready.");
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});

test("both provider turns share a bounded deadline and report only authorized tools", async () => {
  const controller = new SupportController(null);
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  const tools = [];
  let signal;
  try {
    globalThis.fetch = async (_url, options) => {
      assert.ok(options.signal instanceof AbortSignal);
      if (!signal) {
        signal = options.signal;
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "a",
                    type: "function",
                    function: { name: "get_delay_reason", arguments: "{}" },
                  },
                ],
              },
            },
          ],
        });
      }
      assert.equal(options.signal, signal);
      return Response.json({
        choices: [{ message: { content: "Invented delay" } }],
      });
    };
    const fallback = "No delay reason is known.";
    const answer = await controller.modelAnswer(
      "why is it late?",
      {
        status: "READY",
        eta: null,
        reason: "UNKNOWN",
        position: null,
      },
      fallback,
      () => assert.fail("Unverified response accepted"),
      tools,
    );
    assert.deepEqual(tools, ["get_delay_reason"]);
    assert.equal(answer, fallback);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});
