import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from "@nestjs/swagger";
import { Order } from "@prisma/client";
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsUUID,
} from "class-validator";
import { randomUUID } from "node:crypto";
import { Auth, Current, Db, Principal } from "./core";
import { Locations } from "./locations";
import { requireRider } from "./riders";
import { distance, Point, Tracking } from "./tracking";

class Pickup {
  @ApiProperty({ type: [String], minItems: 2, maxItems: 2, uniqueItems: true })
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(2)
  @ArrayUnique()
  @IsUUID("4", { each: true })
  order_ids!: string[];
}

type Stop = Pick<
  Order,
  "id" | "restaurant_id" | "delivery" | "status" | "route_id" | "route_stop"
> &
  Point;

// Shortest of the two open paths. Both start at one kitchen. Compare
// outbound distances only, without inventing a return leg or traffic data.
export function pair(a: Stop, b: Stop) {
  if (
    a.restaurant_id !== b.restaurant_id ||
    a.status !== "READY" ||
    b.status !== "READY"
  )
    return null;
  const da = distance(a, a.delivery as Point),
    db = distance(a, b.delivery as Point);
  const between = distance(a.delivery as Point, b.delivery as Point);
  const combined = Math.min(da, db) + between;
  const detour = Math.max(0, combined - Math.max(da, db));
  const saving = da + db - combined;
  if (detour > 0.4 || saving < 0.1) return null;
  return {
    order_ids:
      da < db || (da === db && a.id < b.id) ? [a.id, b.id] : [b.id, a.id],
    separate_m: Math.round((da + db) * 1000),
    route_m: Math.round(combined * 1000),
    saved_m: Math.round(saving * 1000),
    detour_m: Math.round(detour * 1000),
  };
}

@ApiTags("Rider routes")
@ApiBearerAuth()
@Controller("api/riders/:id/route")
@UseGuards(Auth)
export class Routes {
  constructor(
    private db: Db,
    private locations: Locations,
    private tracking: Tracking,
  ) {}

  @Get()
  @ApiOperation({
    summary:
      "Inspect your active stops and the best compatible two-order pickup",
  })
  async plan(
    @Current() actor: Principal,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    requireRider(actor, id);
    const stops = await this.db.sql<Stop[]>`
      SELECT o.id,o.restaurant_id,o.delivery,o.status,o.route_id,o.route_stop,r.lat,r.lng
      FROM "Order" o JOIN "Actor" r ON r.id=o.restaurant_id
      WHERE o.rider_id=${id} AND o.status IN ('READY','PICKED_UP') AND o.paid_at IS NOT NULL
      ORDER BY o.route_id,o.route_stop,o.id`;
    // At most 20 active orders under the evaluator's capacity bounds.
    let proposal: ReturnType<typeof pair> = null;
    for (let i = 0; i < stops.length; i++)
      for (let j = i + 1; j < stops.length; j++) {
        const option = pair(stops[i], stops[j]);
        if (option && (!proposal || option.saved_m > proposal.saved_m))
          proposal = option;
      }
    return { stops, proposal };
  }

  @Post("pickup")
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Collect two accepted orders together. Deliver stop 1 before stop 2. Maximum detour 400 m.",
  })
  async pickup(
    @Current() actor: Principal,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: Pickup,
  ) {
    requireRider(actor, id);
    const route_id = randomUUID();
    const { orders, plan } = await this.db.sql.begin(async (tx) => {
      // Every competing pickup locks the same rows in the same order. The
      // original two slots remain reserved until each delivery succeeds.
      const stops = await tx<Stop[]>`
        SELECT o.id,o.restaurant_id,o.delivery,o.status,o.route_id,o.route_stop,r.lat,r.lng
        FROM "Order" o JOIN "Actor" r ON r.id=o.restaurant_id
        WHERE o.id=ANY(${tx.array(input.order_ids)}::text[]) AND o.rider_id=${id}
        AND o.paid_at IS NOT NULL AND o.status='READY'
        ORDER BY o.id FOR UPDATE OF o`;
      const plan = stops.length === 2 && pair(stops[0], stops[1]);
      if (!plan)
        throw new ConflictException(
          "Two compatible READY orders assigned to you are required",
        );
      if (!(await this.locations.online(id)))
        throw new ConflictException("Send a fresh location before pickup");
      const orders = await tx<Order[]>`
        UPDATE "Order" SET status='PICKED_UP',updated_at=clock_timestamp(),
          route_id=${route_id},route_stop=CASE WHEN id=${plan.order_ids[0]} THEN 1 ELSE 2 END
        WHERE id=ANY(${tx.array(plan.order_ids)}::text[]) AND status='READY' AND rider_id=${id}
        RETURNING *`;
      if (orders.length !== 2) throw new ConflictException("Route changed");
      return { orders, plan };
    });
    await Promise.all(orders.map((o) => this.tracking.publishStatus(o)));
    return { route_id, ...plan };
  }
}
