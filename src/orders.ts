import {
  Controller,
  Post,
  Get,
  Headers,
  Body,
  Param,
  ParseUUIDPipe,
  UseGuards,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiConflictResponse,
} from "@nestjs/swagger";
import { OrderResponse, ErrorEnvelope } from "./responses";
import { Status, Role, Order } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { Db, Auth, Current, Principal, authorize } from "./core";
import { Tracking } from "./tracking";
import { DispatchWorker } from "./dispatch";
import { CreateOrder, Change } from "./dto";

const rules: Partial<Record<Status, [Status[], Role[]]>> = {
  ACCEPTED: [["PLACED"], ["RESTAURANT"]],
  READY: [["ACCEPTED"], ["RESTAURANT"]],
  PICKED_UP: [["READY"], ["RIDER"]],
  DELIVERED: [["PICKED_UP"], ["RIDER"]],
  CANCELLED: [
    ["PLACED", "ACCEPTED"],
    ["CUSTOMER", "RESTAURANT", "ADMIN"],
  ],
};
function view({ hash, key, route_id, ...order }: Order) {
  return order;
}

@Controller("api/orders")
@ApiBearerAuth()
@UseGuards(Auth)
export class Orders {
  constructor(
    private db: Db,
    private tracking: Tracking,
    private worker: DispatchWorker,
  ) {}
  @Post()
  @ApiOperation({
    summary:
      "Create a PLACED order as its customer or retrieve the same checkout on retry",
  })
  @ApiHeader({
    name: "Idempotency-Key",
    required: true,
    description:
      "Use a unique key for each checkout. Reuse it only with the same body.",
    schema: { type: "string", minLength: 1, maxLength: 128 },
  })
  @ApiCreatedResponse({ type: OrderResponse })
  @ApiConflictResponse({
    type: ErrorEnvelope,
    description: "The customer reused a key with different order data.",
  })
  async create(
    @Current() user: Principal,
    @Headers("idempotency-key") key: string,
    @Body() input: CreateOrder,
  ) {
    if (user.role !== "CUSTOMER") throw new ForbiddenException();
    if (!key?.trim() || key.length > 128)
      throw new BadRequestException("Invalid Idempotency-Key");
    const {
      restaurant_id,
      total,
      delivery: { lat, lng },
    } = input;
    const customer_id = user.id;
    const hash = createHash("sha256")
      .update(JSON.stringify([restaurant_id, total, lat, lng]))
      .digest("hex");
    const sql = this.db.sql;
    const [created] = await sql<Order[]>`
      INSERT INTO "Order" (id, restaurant_id, customer_id, total, delivery, key, hash, updated_at)
      SELECT ${randomUUID()}, id, ${customer_id}, ${total}, ${sql.json({ lat, lng })}, ${key}, ${hash}, now()
      FROM "Actor" WHERE id = ${restaurant_id} AND role = 'RESTAURANT'
      ON CONFLICT (customer_id, key) DO NOTHING RETURNING *`;
    // A concurrent insert that won the unique key is visible in the next snapshot.
    const order =
      created ??
      (
        await sql<Order[]>`
      SELECT * FROM "Order" WHERE customer_id = ${customer_id} AND key = ${key}`
      )[0];
    if (!order) throw new BadRequestException("Invalid restaurant");
    if (order.hash !== hash)
      throw new ConflictException(
        "Idempotency key reused with different payload",
      );
    return view(order);
  }
  @Get(":id")
  @ApiOperation({ summary: "Read an order as a participant or admin" })
  @ApiOkResponse({ type: OrderResponse })
  async read(
    @Current() user: Principal,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    const order = await this.db.orderById(id);
    authorize(user, order);
    return view(order);
  }
  @Post(":id/status")
  @ApiOperation({
    summary: "Advance a paid order or cancel before READY",
    description:
      "Restaurant → ACCEPTED then READY. Assigned rider → PICKED_UP then DELIVERED. Customer, restaurant or admin → CANCELLED from PLACED or ACCEPTED.",
  })
  @ApiCreatedResponse({ type: OrderResponse })
  @ApiConflictResponse({
    type: ErrorEnvelope,
    description: "Missing payment, illegal transition or concurrent update.",
  })
  async change(
    @Current() user: Principal,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: Change,
  ) {
    const status = body.status;
    const order = await this.db.orderById(id);
    authorize(user, order);
    const rule = rules[status];
    if (!rule || !rule[0].includes(order.status))
      throw new ConflictException("Illegal transition");
    if (!rule[1].includes(user.role)) throw new ForbiddenException();
    if (status === "ACCEPTED" && !order.paid_at)
      throw new ConflictException("Payment required");

    if (status === "DELIVERED" && order.route_stop === 2) {
      // DELIVERED is terminal. Once true, this cannot be invalidated by a race.
      const [first] = await this.db.sql`SELECT status FROM "Order"
        WHERE route_id=${order.route_id} AND route_stop=1`;
      if (first?.status !== "DELIVERED")
        throw new ConflictException(
          "Deliver the first route stop before the second",
        );
    }

    // The conditional update elects one winner. Only its RETURNING row can
    // enqueue dispatch or release capacity, all in the same atomic statement.
    const [changed] = await this.db.sql<Order[]>`
      WITH changed AS (
        UPDATE "Order" SET status = ${status}, updated_at = clock_timestamp()
        WHERE id = ${id} AND status = ${order.status}
          AND rider_id IS NOT DISTINCT FROM ${order.rider_id}
          AND (status <> 'PLACED' OR ${status}::"Status" <> 'ACCEPTED' OR paid_at IS NOT NULL)
        RETURNING *
      ), queued AS (
        INSERT INTO "DispatchJob" (order_id) SELECT id FROM changed WHERE status = 'READY'
      ), released AS (
        UPDATE "Actor" a SET used = used - 1 FROM changed c
        WHERE c.status = 'DELIVERED' AND a.id = c.rider_id
      )
      SELECT * FROM changed`;
    if (!changed) throw new ConflictException("Order changed");
    // Only signal after the queue insert commits. Dispatch runs on a timer.
    if (changed.status === "READY") this.worker.notifyReady();
    await this.tracking.publishStatus(changed);
    return view(changed);
  }
}
