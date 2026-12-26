import { Controller, Get, Param, ParseUUIDPipe, UseGuards, ForbiddenException, NotFoundException } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Auth, Current, Db, Principal } from "./core";
import { SupportTools } from "./support";
import { Locations } from "./locations";

@ApiTags("Ops")
@ApiBearerAuth()
@UseGuards(Auth)
@Controller("api/ops/orders")
export class DispatchExplainer {
  constructor(private db: Db, private locations: Locations, private tools: SupportTools) {}

  @Get(":id/dispatch-explain")
  @ApiOperation({ summary: "Explain dispatch blockers and show offer evidence (admin only)" })
  async explain(@Current() actor: Principal, @Param("id", ParseUUIDPipe) id: string) {
    if (actor.role !== "ADMIN") throw new ForbiddenException();
    const order = await this.db.orderById(id);
    if (!order) throw new NotFoundException();
    const sql = this.db.sql;
    const [pickup] = await sql<{lat: number; lng: number}[]>`SELECT lat, lng FROM "Actor" WHERE id = ${order.restaurant_id}`;
    const offers = await sql`SELECT offer_id, rider_id, state, expires_at,
      GREATEST(0, EXTRACT(EPOCH FROM expires_at - clock_timestamp()))::int AS seconds_remaining
      FROM "Offer" WHERE order_id = ${id} ORDER BY expires_at, offer_id`;
    const [job] = await sql`SELECT due FROM "DispatchJob" WHERE order_id = ${id}`;
    const nearby = await this.locations.nearest(pickup);
    const riders = nearby.length ? await sql`SELECT id, capacity, used FROM "Actor"
      WHERE id = ANY(${sql.array(nearby)}::text[]) AND role = 'RIDER'` : [];
    const free = riders.filter(r => r.used < r.capacity).length;
    const pending = offers.find(o => o.state === "PENDING");
    const online = order.rider_id && ["READY","PICKED_UP"].includes(order.status) ? await this.locations.online(order.rider_id) : false;
    let reason: string;
    let action: string;
    if (["DELIVERED", "CANCELLED"].includes(order.status)) {
      reason = "CLOSED"; action = "No dispatch action is needed.";
    } else if (order.rider_id) {
      reason = online ? "RIDER_ASSIGNED" : "ASSIGNED_RIDER_OFFLINE";
      action = online ? "Follow the order tracking stream." : "Contact the assigned rider for a fresh location update.";
    } else if (order.status !== "READY") {
      reason = "NOT_READY"; action = "Dispatch starts after the restaurant marks the paid order READY.";
    } else if (!job) {
      reason = "MISSING_QUEUE_JOB"; action = "Investigate the missing dispatch job before attempting recovery.";
    } else if (pending) {
      reason = pending.seconds_remaining > 0 ? "AWAITING_RIDER_REPLY" : "EXPIRY_PENDING";
      action = pending.seconds_remaining > 0 ? "Wait for acceptance or the offer deadline." : "Check that the dispatch worker is processing expired offers.";
    } else if (!riders.length) {
      reason = "NO_ONLINE_RIDERS_IN_RADIUS"; action = "Ask riders near the restaurant to go online.";
    } else if (!free) {
      reason = "NEARBY_CAPACITY_FULL"; action = "Wait for deliveries to release capacity or bring another rider online.";
    } else {
      reason = "SEARCH_PENDING"; action = "The worker will recheck capacity and any offer cooldowns on its next attempt.";
    }
    return {
      order_id: id, order_status: order.status, observed_at: new Date().toISOString(),
      delay_reason: this.tools.classifyDelay(order, online),
      reason, suggested_action: action, queue_due_at: job?.due ?? null,
      nearby_online_riders: riders.length, nearby_riders_with_capacity: free,
      offers,
      evidence_scope: "Current observations can change concurrently. Offer history records outcomes and deadlines, not historical rider distances. Suggestions never change assignments.",
    };
  }
}
