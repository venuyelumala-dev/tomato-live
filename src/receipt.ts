import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Auth, authorize, Current, Db, Principal } from "./core";
import { surge } from "./dispatch";

@ApiTags("Orders")
@ApiBearerAuth()
@Controller("api/orders")
@UseGuards(Auth)
export class DispatchReceipt {
  constructor(private db: Db) {}
  @Get(":id/dispatch")
  @ApiOperation({
    summary:
      "Review your order's measured dispatch attempts without other riders' or customers' details",
  })
  async receipt(
    @Current() actor: Principal,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    const order = await this.db.orderById(id);
    authorize(actor, order);
    const rows = await this.db.sql`
      SELECT state,open_orders,nearby_count,rider_rank,
      expires_at - interval '30 seconds' AS offered_at, expires_at,accepted_at,
      round(extract(epoch FROM (expires_at - interval '30 seconds' - (ready_at AT TIME ZONE 'UTC')))*1000)::int8 AS wait_ms,
      round(extract(epoch FROM (accepted_at - expires_at + interval '30 seconds'))*1000)::int AS response_ms
      FROM "Offer" WHERE order_id=${id} ORDER BY expires_at,offer_id`;
    return {
      order_id: id,
      status: order.status,
      route_stop: order.route_stop,
      attempts: rows.map(({ wait_ms, ...row }) => ({
        ...row,
        wait_ms: wait_ms === null ? null : Number(wait_ms),
        mode:
          row.open_orders === null
            ? null
            : surge(row.open_orders, row.nearby_count)
              ? "SURGE"
              : "NORMAL",
      })),
    };
  }
}
