import {
  Body,
  Controller,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Post,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiProperty, ApiTags } from "@nestjs/swagger";
import { IsIn, IsUUID } from "class-validator";
import { Order } from "@prisma/client";
import { Auth, Current, Db, Principal } from "./core";
import { Tracking } from "./tracking";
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
    const order = await this.db.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException();
    if (actor.role !== "ADMIN" && actor.id !== order.customer_id)
      throw new ForbiddenException();
    return order;
  }
  async getRiderLocation(order: Order) {
    return order.rider_id ? this.tracking.riderPosition(order.rider_id) : null;
  }
  async getOrderEta(order: Order) {
    return (await this.tracking.snapshot(order)).eta_seconds;
  }
  classifyDelay(order: Order, online: boolean) {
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
  constructor(private tools: SupportTools) {}
  @Post("ask") async ask(@Current() actor: Principal, @Body() input: Ask) {
    const order = await this.tools.getOrderStatus(input.order_id, actor);
    const position = await this.tools.getRiderLocation(order);
    const eta = await this.tools.getOrderEta(order);
    const reason = this.tools.classifyDelay(order, !!position);
    const status = order.status;
    const answer =
      input.question === "where is my order?"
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
      answer: await this.modelAnswer(
        input.question,
        { status, eta, reason, position },
        answer,
      ),
      order_status: status,
      eta_seconds: eta,
      delay_reason: reason,
    };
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
  ) {
    if (!process.env.GEMINI_API_KEY) return fallback;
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
      const deadline = Date.now() + 45000;
      const request = async (messages: any[], choice: any) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (Date.now() >= deadline) throw Error("AI provider timeout");
          const res = await fetch(
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
            {
              method: "POST",
              headers: {
                Authorization: "Bearer " + process.env.GEMINI_API_KEY,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model: process.env.GEMINI_MODEL || "gemma-4-31b-it",
                temperature: 0,
                max_tokens: 140,
                messages,
                tools,
                tool_choice: choice,
              }),
              signal: AbortSignal.timeout(
                Math.min(35000, Math.max(1, deadline - Date.now())),
              ),
            },
          );
          if (res.ok) return ((await res.json()) as any).choices[0].message;
          if (attempt === 0 && [429, 503].includes(res.status)) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            continue;
          }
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
        if (!(tool.function.name in values)) return fallback;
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
      return typeof answer === "string" && safeAnswers.includes(answer)
        ? answer
        : fallback;
    } catch {
      return fallback;
    }
  }
}
