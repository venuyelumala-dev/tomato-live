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
import { ApiBearerAuth, ApiHeader } from "@nestjs/swagger";
import { Status, Role, Order } from "@prisma/client";
import { createHash } from "node:crypto";
import { Db, Auth, Current, Principal, authorize } from "./core";
import { Tracking } from "./tracking";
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
function view({ hash, key, ...order }: Order) {
  return order;
}

@Controller("api/orders")
@ApiBearerAuth()
@UseGuards(Auth)
export class Orders {
  constructor(
    private db: Db,
    private tracking: Tracking,
  ) {}
  @Post()
  @ApiHeader({ name: "Idempotency-Key", required: true })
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
    if (
      !(await this.db.actor.findFirst({
        where: { id: restaurant_id, role: "RESTAURANT" },
      }))
    )
      throw new BadRequestException("Invalid restaurant");
    const order = await this.db.$transaction(async (tx) => {
      await tx.order.createMany({
        data: [
          {
            restaurant_id,
            customer_id,
            total,
            delivery: { lat, lng },
            key,
            hash,
          },
        ],
        skipDuplicates: true,
      });
      return tx.order.findUniqueOrThrow({
        where: { customer_id_key: { customer_id, key } },
      });
    });
    if (order.hash !== hash)
      throw new ConflictException(
        "Idempotency key reused with different payload",
      );
    return view(order);
  }
  @Get(":id")
  async read(
    @Current() user: Principal,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    const order = await this.db.order.findUnique({ where: { id } });
    authorize(user, order);
    return view(order);
  }
  @Post(":id/status")
  async change(
    @Current() user: Principal,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: Change,
  ) {
    const status = body.status;
    const changed = await this.db.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { id } });
      authorize(user, order);
      const rule = rules[status];
      if (!rule || !rule[0].includes(order.status))
        throw new ConflictException("Illegal transition");
      if (!rule[1].includes(user.role)) throw new ForbiddenException();
      if (status === "ACCEPTED" && !order.paid_at)
        throw new ConflictException("Payment required");
      const result = await tx.order.updateMany({
        where: { id, status: order.status, rider_id: order.rider_id },
        data: { status },
      });
      if (!result.count) throw new ConflictException("Order changed");
      // Only the winner of PICKED_UP -> DELIVERED can release this slot.
      if (status === "DELIVERED")
        await tx.actor.update({
          where: { id: user.id },
          data: { used: { decrement: 1 } },
        });
      if (status === "READY")
        await tx.dispatchJob.create({ data: { order_id: id } });
      return view(await tx.order.findUniqueOrThrow({ where: { id } }));
    });
    await this.tracking.publish(id, {
      type: "status",
      ...(await this.tracking.snapshot(changed)),
    });
    return changed;
  }
}
