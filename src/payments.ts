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
    return this.db.$transaction(async (tx) => {
      const updated = await tx.order.updateMany({
        where: { id: order_id, status: "PLACED", paid_at: null, total: amount },
        data: { paid_at: new Date() },
      });
      if (!updated.count)
        throw new ConflictException("Order cannot receive this payment");
      const saved = await tx.payment.createMany({
        data: [{ id: event.id, order_id, amount }],
        skipDuplicates: true,
      });
      if (!saved.count) throw new ConflictException("Duplicate event");
      return { received: true };
    });
  }
}
