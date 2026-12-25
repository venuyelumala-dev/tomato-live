import {
  Controller,
  Post,
  Body,
  Req,
  RawBodyRequest,
  Headers,
  HttpCode,
  UnauthorizedException,
  ConflictException,
} from "@nestjs/common";
import { ApiHeader } from "@nestjs/swagger";
import { Request } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import postgres from "postgres";
import { Db } from "./core";
import { Webhook } from "./dto";

@Controller("api/payments")
export class Payments {
  constructor(private db: Db) {}
  @Post("webhook")
  @HttpCode(200)
  @ApiHeader({ name: "X-Signature", required: true })
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers("x-signature") header: string,
    @Body() event: Webhook,
  ) {
    const sig = /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(header);
    if (
      !sig ||
      !req.rawBody ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(sig[1])) > 300
    )
      throw new UnauthorizedException();
    const mac = createHmac("sha256", process.env.WEBHOOK_SECRET!)
      .update(sig[1] + ".")
      .update(req.rawBody)
      .digest();
    if (!timingSafeEqual(mac, Buffer.from(sig[2], "hex")))
      throw new UnauthorizedException();
    const { order_id, amount } = event.data;
    // A duplicate event aborts the entire statement, including the paid_at update.
    try {
      const saved = await this.db.sql`
        WITH paid AS (
          UPDATE "Order" SET paid_at = now(), updated_at = now()
          WHERE id = ${order_id} AND status = 'PLACED' AND paid_at IS NULL AND total = ${amount}
          RETURNING id, total
        )
        INSERT INTO "Payment" (id, order_id, amount)
        SELECT ${event.id}, id, total FROM paid`;
      if (!saved.count) throw new ConflictException("Order cannot receive this payment");
      return { received: true };
    } catch (error) {
      if (error instanceof postgres.PostgresError && error.code === "23505")
        throw new ConflictException("Duplicate event");
      throw error;
    }
  }
}
