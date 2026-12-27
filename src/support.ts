import {
  Body,
  Controller,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Post,
  Res,
  HttpException,
  UseGuards,
} from "@nestjs/common";
import { Locations } from "./locations";
import { Response } from "express";
import {
  ApiResponse,
  ApiCreatedResponse,
  ApiOperation,
  ApiBearerAuth,
  ApiProperty,
  ApiTags,
} from "@nestjs/swagger";
import { IsIn, IsUUID } from "class-validator";
import { Order } from "@prisma/client";
import { Auth, Current, Db, Principal } from "./core";
import { Tracking } from "./tracking";
import { ErrorEnvelope, SupportAnswer } from "./responses";
type SupportTool = "get_order_status" | "get_delay_reason";

class Ask {
  @ApiProperty({ format: "uuid" }) @IsUUID() order_id!: string;
  @ApiProperty({ enum: ["where is my order?", "why is it late?"] })
  @IsIn(["where is my order?", "why is it late?"])
  question!: string;
}
@Injectable()
export class SupportTools {
  constructor(
    private db: Db,
    private tracking: Tracking,
  ) {}
  async getOrderStatus(id: string, actor: Principal) {
    const order = await this.db.orderById(id);
    if (!order) throw new NotFoundException();
    if (actor.role !== "ADMIN" && actor.id !== order.customer_id)
      throw new ForbiddenException();
    return order;
  }
  async getRiderLocation(order: Order) {
    if (!["READY", "PICKED_UP"].includes(order.status)) return null;
    return order.rider_id ? this.tracking.riderPosition(order.rider_id) : null;
  }
  async getOrderEta(order: Order) {
    return (await this.tracking.snapshot(order)).eta_seconds;
  }
  classifyDelay(order: Order, online: boolean) {
    if (order.status === "CANCELLED") return "UNKNOWN";
    if (order.status === "DELIVERED")
      return order.updated_at.getTime() - order.created_at.getTime() >
        45 * 60_000
        ? "DELIVERY_DELAY"
        : "ON_TIME";
    if (
      order.status === "READY" &&
      !order.rider_id &&
      Date.now() - order.updated_at.getTime() > 5 * 60_000
    )
      return "RIDER_UNAVAILABLE";
    if (order.rider_id && !online) return "RIDER_OFFLINE";
    if (Date.now() - order.created_at.getTime() > 45 * 60_000)
      return "DELIVERY_DELAY";
    return "UNKNOWN";
  }
}
@ApiTags("Support")
@ApiBearerAuth()
@Controller("api/support")
@UseGuards(Auth)
export class SupportController {
  private readonly logger = new Logger(SupportController.name);
  private retryPrimaryAt = 0;
  private readonly primary = process.env.GEMINI_MODEL || "gemma-4-31b-it";
  private readonly backup =
    process.env.GEMINI_FALLBACK_MODEL ?? "gemini-3.1-flash-lite";
  constructor(
    private tools: SupportTools,
    private store: Locations,
  ) {}
  @ApiOperation({
    summary: "Ask about your order’s status or delay using verified order data",
  })
  @ApiCreatedResponse({ type: SupportAnswer })
  @ApiResponse({
    status: 429,
    type: ErrorEnvelope,
    description:
      "10 questions per authenticated actor per minute. See Retry-After.",
  })
  @Post("ask")
  async ask(
    @Current() actor: Principal,
    @Body() input: Ask,
    @Res({ passthrough: true }) res: Response,
  ) {
    const seconds = await this.store.supportRetryAfter(actor.id);
    if (seconds) {
      res.setHeader("Retry-After", seconds);
      throw new HttpException("Too many support requests", 429);
    }
    const expected =
      input.question === "where is my order?"
        ? "get_order_status"
        : "get_delay_reason";
    // Verify ownership before contacting either model. Only the server can
    // bind a tool call to an order and the authenticated principal.
    const read = (tool: SupportTool) =>
      this.execute(tool, input.order_id, actor);
    const current = await read(expected);
    const apiKey = process.env.GEMINI_API_KEY;
    const canSwitch =
      !!this.backup && this.backup !== "off" && this.backup !== this.primary;
    const deadline = AbortSignal.timeout(8000);
    const providerTools: string[] = [];
    if (apiKey && (!canSwitch || Date.now() >= this.retryPrimaryAt)) {
      let verified = false;
      const answer = await this.modelAnswer(
        input.question,
        current.facts,
        current.answer,
        () => {
          verified = true;
        },
        providerTools,
        canSwitch
          ? AbortSignal.any([deadline, AbortSignal.timeout(2800)])
          : deadline,
      );
      if (verified) {
        this.retryPrimaryAt = 0;
        // The order can change while the provider is responding.
        const fresh = await read(expected);
        // The status sentence can stay identical while a rider moves or
        // goes offline. Never keep a previously verified ETA in that case.
        const unchanged =
          fresh.answer === current.answer &&
          fresh.result.eta_seconds === current.result.eta_seconds;
        return {
          ...fresh.result,
          answer: unchanged ? answer : fresh.answer,
          answer_source: "gemini_tools",
          provider_model: this.primary,
          provider_tools: providerTools,
          answer_mode: unchanged ? "verified_text" : "tool_result",
        };
      }
      // Do not spend the primary timeout on every customer during an outage.
      if (canSwitch) this.retryPrimaryAt = Date.now() + 60000;
    }
    if (apiKey && canSwitch && !deadline.aborted) {
      const tool = await this.selectTool(
        input.question,
        expected,
        apiKey,
        deadline,
      );
      if (tool === expected) {
        // Execute the selected tool against fresh authorized data. No second
        // generation is needed and no model-supplied prose reaches the user.
        const fresh = await read(tool);
        return {
          ...fresh.result,
          answer: fresh.answer,
          answer_source: "gemini_tools",
          provider_model: this.backup,
          provider_tools: [tool],
          answer_mode: "tool_result",
        };
      }
    }
    const fresh = apiKey ? await read(expected) : current;
    return {
      ...fresh.result,
      answer: fresh.answer,
      answer_source: "verified_fallback",
      provider_model: null,
      provider_tools: providerTools,
      answer_mode: "deterministic",
    };
  }

  private async execute(tool: SupportTool, id: string, actor: Principal) {
    const order = await this.tools.getOrderStatus(id, actor);
    const position = await this.tools.getRiderLocation(order);
    const eta = await this.tools.getOrderEta(order);
    const reason = this.tools.classifyDelay(order, !!position);
    const status = order.status;
    const answer =
      tool === "get_order_status"
        ? status === "DELIVERED"
          ? "Your order has been delivered."
          : status === "CANCELLED"
            ? "Your order was cancelled."
            : status === "PLACED"
              ? "Your order has been placed and is awaiting restaurant acceptance."
              : status === "ACCEPTED"
                ? "The restaurant accepted your order."
                : status === "READY" && !order.rider_id
                  ? "Your order is ready. We are finding a rider."
                  : status === "READY"
                    ? "Your order is ready and a rider is assigned."
                    : `Your order is ${status.toLowerCase().replace("_", " ")}.`
        : reason === "RIDER_UNAVAILABLE"
          ? "Your order is ready, and rider assignment is taking longer than expected."
          : reason === "RIDER_OFFLINE"
            ? "Your assigned rider has not sent a recent location update."
            : reason === "DELIVERY_DELAY"
              ? status === "DELIVERED"
                ? "Your order was delivered after the 45-minute target."
                : "Your order is taking longer than the 45-minute target."
              : reason === "ON_TIME"
                ? "Your order has been delivered."
                : `I cannot confirm a delay reason from the available order data. Your order is ${status.toLowerCase().replace("_", " ")}.`;
    return {
      answer,
      facts: { status, eta, reason, position },
      result: { order_status: status, eta_seconds: eta, delay_reason: reason },
    };
  }

  // Native Gemini function calling only needs the whitelisted question.
  // Never send identifiers, coordinates, tokens or order details to the backup.
  private async selectTool(
    question: string,
    expected: SupportTool,
    key: string,
    deadline: AbortSignal,
    retry = true,
  ): Promise<SupportTool | null> {
    if (deadline.aborted || !/^[a-z0-9._-]+$/i.test(this.backup)) return null;
    // Reserve time for a second attempt if the first connection stalls.
    // Both attempts remain bounded by the original request deadline.
    const signal = retry
      ? AbortSignal.any([deadline, AbortSignal.timeout(2500)])
      : deadline;
    let transient = true;
    let failure = "invalid tool response";
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${this.backup}:generateContent`,
        {
          method: "POST",
          headers: {
            "x-goog-api-key": key,
            "Content-Type": "application/json",
          },
          signal,
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: question }] }],
            tools: [
              {
                functionDeclarations: [
                  {
                    name: "get_order_status",
                    description:
                      "Locate the customer's current order and estimate its arrival.",
                  },
                  {
                    name: "get_delay_reason",
                    description:
                      "Explain why an order is late using verified delay evidence.",
                  },
                ],
              },
            ],
            // A delay lookup already includes the current order status. A
            // status-only lookup cannot establish why a delivery is late.
            toolConfig: {
              functionCallingConfig: {
                mode: "ANY",
                allowedFunctionNames: [expected],
              },
            },
            generationConfig: { temperature: 0, maxOutputTokens: 256 },
          }),
        },
      );
      transient = [502, 503, 504].includes(res.status);
      if (!res.ok) {
        failure = "HTTP " + res.status;
        await res.body?.cancel();
      } else {
        const data = (await res.json()) as {
          candidates?: Array<{
            content?: {
              parts?: Array<{
                functionCall?: {
                  name?: string;
                  args?: Record<string, unknown>;
                };
              }>;
            };
          }>;
        };
        signal.throwIfAborted();
        const calls = data.candidates?.[0]?.content?.parts?.filter(
          (p) => p.functionCall,
        );
        const call = calls?.[0]?.functionCall;
        if (
          calls?.length === 1 &&
          call &&
          call.name === expected &&
          (call.args === undefined ||
            (call.args !== null &&
              typeof call.args === "object" &&
              !Array.isArray(call.args) &&
              Object.keys(call.args).length === 0))
        )
          return call.name;
      }
    } catch {
      failure = signal.aborted ? "timeout" : "transport or invalid response";
      transient ||= signal.aborted;
    }
    if (retry && transient && !deadline.aborted)
      return this.selectTool(question, expected, key, deadline, false);
    this.logger.warn("Backup support model failed due to " + failure);
    return null;
  }

  private async modelAnswer(
    question: string,
    facts: {
      status: string;
      eta: number | null;
      reason: string;
      position: unknown;
    },
    fallback: string,
    onVerified?: () => void,
    providerTools: string[] = [],
    signal = AbortSignal.timeout(8000),
  ) {
    if (!process.env.GEMINI_API_KEY) return fallback;
    // Both turns and any retries share one deadline. Never log user data,
    // credentials, raw provider responses or error objects.
    let failure = "transport or invalid response";
    try {
      const safeAnswers = [fallback];
      if (
        facts.eta !== null &&
        facts.status !== "DELIVERED" &&
        facts.status !== "CANCELLED"
      )
        safeAnswers.push(
          `${fallback} Estimated arrival in about ${Math.ceil(facts.eta / 60)} minutes.`,
        );
      const tools = [
        "get_safe_answers",
        "get_order_status",
        "get_rider_location",
        "get_order_eta",
        "get_delay_reason",
      ].map((name) => ({
        type: "function",
        function: {
          name,
          description: "Read the current verified order fact",
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
      }));
      const request = async (messages: any[], choice: any) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          signal.throwIfAborted();
          const res = await fetch(
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
            {
              method: "POST",
              headers: {
                Authorization: "Bearer " + process.env.GEMINI_API_KEY,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model: this.primary,
                temperature: 0,
                max_tokens: 140,
                messages,
                tools,
                tool_choice: choice,
              }),
              signal,
            },
          );
          if (res.ok) return ((await res.json()) as any).choices[0].message;
          await res.body?.cancel();
          if (attempt === 0 && [429, 503].includes(res.status)) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            continue;
          }
          failure = "HTTP " + res.status;
          throw Error("AI provider unavailable");
        }
      };
      const messages: any[] = [
        {
          role: "system",
          content:
            "Call a tool first. Then reply with exactly one sentence from this JSON array, with identical wording and punctuation: " +
            JSON.stringify(safeAnswers) +
            " Use only tool results to choose. Do not add any other text.",
        },
        { role: "user", content: question },
      ];
      const called = await request(messages, "required");
      if (!called.tool_calls?.length) return fallback;
      messages.push(called);
      const values: Record<string, unknown> = {
        get_safe_answers: safeAnswers,
        get_order_status: facts.status,
        get_rider_location: facts.position,
        get_order_eta: facts.eta,
        get_delay_reason: facts.reason,
      };
      for (const tool of called.tool_calls) {
        if (!Object.hasOwn(values, tool.function.name)) return fallback;
        providerTools.push(tool.function.name);
        messages.push({
          role: "tool",
          tool_call_id: tool.id,
          content: JSON.stringify(values[tool.function.name]),
        });
      }
      const final = await request(messages, "none");
      const answer = final.content?.trim();
      // The model selects wording from server-created facts. It cannot add
      // another status or an unsupported delay claim to the customer reply.
      if (typeof answer !== "string" || !safeAnswers.includes(answer))
        return fallback;
      onVerified?.();
      return answer;
    } catch {
      this.logger.warn(
        "Primary support model failed due to " +
          (signal.aborted ? "timeout" : failure),
      );
      return fallback;
    }
  }
}
