import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiProperty,
} from "@nestjs/swagger";
import { SignedIdentity, Current, Principal, Db } from "./core";
import { Order } from "@prisma/client";
import { Tracking } from "./tracking";
import { GeoPoint } from "./dto";
import { Locations } from "./locations";
import { setImmediate as nextTurn } from "node:timers/promises";

class OfferRef {
  @ApiProperty({ format: "uuid" }) offer_id!: string;
  @ApiProperty({ format: "uuid" }) order_id!: string;
}

class OfferList {
  @ApiProperty({ type: [OfferRef] }) offers!: OfferRef[];
}

class Assignment extends OfferRef {
  @ApiProperty({ format: "uuid" }) rider_id!: string;
}

class CapacitySnapshot {
  @ApiProperty() capacity!: number;
  @ApiProperty({
    description:
      "Slots held by unanswered offers, including those awaiting expiry cleanup",
  })
  pending!: number;
  @ApiProperty({ description: "Assigned READY and PICKED_UP orders" })
  active!: number;
  @ApiProperty({ description: "Stored reservation counter" }) used!: number;
  @ApiProperty() free!: number;
  @ApiProperty({
    description:
      "The counter matches pending plus active and is within capacity",
  })
  consistent!: boolean;
}

export function requireRider(user: Principal, id: string) {
  if (user.role !== "RIDER" || id !== user.id) throw new ForbiddenException();
}

@ApiTags("Riders")
@ApiBearerAuth()
@UseGuards(SignedIdentity)
@Controller("api/riders/:id")
export class Riders {
  private polls?: {
    ids: Set<string>;
    result: Promise<Map<string, OfferRef[]>>;
  };

  constructor(
    private db: Db,
    private locations: Locations,
    private tracking: Tracking,
  ) {}

  @Get("capacity")
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "Reconcile your slots against pending offers and active orders",
  })
  @ApiOkResponse({ type: CapacitySnapshot })
  async capacity(
    @Current() user: Principal,
    @Param("id", ParseUUIDPipe) id: string,
  ): Promise<CapacitySnapshot> {
    requireRider(user, id);
    // One PostgreSQL snapshot. Separate reads can straddle an acceptance or
    // release and report a mismatch even when both transactions are correct.
    const [load] = await this.db.sql<
      Pick<CapacitySnapshot, "capacity" | "used" | "pending" | "active">[]
    >`
      SELECT a.capacity, a.used,
        (SELECT count(*)::int FROM "Offer" f
         WHERE f.rider_id = a.id AND f.state = 'PENDING') AS pending,
        (SELECT count(*)::int FROM "Order" o
         WHERE o.rider_id = a.id AND o.status IN ('READY','PICKED_UP')) AS active
      FROM "Actor" a WHERE a.id = ${id} AND a.role = 'RIDER'`;
    if (!load) throw new NotFoundException("Rider not found");
    const { capacity, used, pending, active } = load;
    return {
      ...load,
      free: capacity - used,
      consistent: used === pending + active && used >= 0 && used <= capacity,
    };
  }

  @Post("location")
  @HttpCode(200)
  @ApiOperation({
    summary: "Refresh this rider's location and 60-second online window",
  })
  @ApiOkResponse({
    schema: {
      type: "object",
      properties: { ok: { type: "boolean", example: true } },
    },
  })
  async location(
    @Current() user: Principal,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() point: GeoPoint,
  ) {
    requireRider(user, id);
    // Redis only. A ping cannot grant dispatch eligibility: the worker also
    // checks the current database role and available capacity under lock.
    await this.locations.update(id, point);
    return { ok: true };
  }

  @Get("offers")
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "List pending offers before their 30-second deadline",
  })
  @ApiOkResponse({ type: OfferList })
  async offers(
    @Current() user: Principal,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    requireRider(user, id);
    // Combine only reads waiting in this event-loop turn. Detach the batch
    // before querying so a later poll can never reuse a previous snapshot.
    if (!this.polls || this.polls.ids.size >= 128) {
      const ids = new Set<string>();
      this.polls = { ids, result: this.readPending(ids) };
    }
    const { ids, result } = this.polls;
    ids.add(id);
    return { offers: (await result).get(id) ?? [] };
  }

  private async readPending(ids: Set<string>) {
    await nextTurn();
    if (this.polls?.ids === ids) this.polls = undefined;
    const sql = this.db.sql;
    const rows = await sql<(OfferRef & { rider_id: string })[]>`
      SELECT f.rider_id, f.offer_id, f.order_id FROM "Offer" f
      JOIN "Actor" a ON a.id = f.rider_id AND a.role = 'RIDER'
      WHERE f.rider_id = ANY(${sql.array([...ids])}::text[])
        AND f.state = 'PENDING' AND f.expires_at > clock_timestamp()
      ORDER BY expires_at, offer_id`;
    const byRider = new Map<string, OfferRef[]>();
    for (const { rider_id, order_id, offer_id } of rows) {
      const offers = byRider.get(rider_id) ?? [];
      offers.push({ order_id, offer_id });
      byRider.set(rider_id, offers);
    }
    return byRider;
  }

  @Post("offers/:offerId/accept")
  @HttpCode(200)
  @ApiOperation({
    summary: "Assign a READY order to the online rider holding its reservation",
  })
  @ApiOkResponse({ type: Assignment })
  @ApiConflictResponse({
    description: "Offline rider, expired offer or order already assigned",
  })
  async accept(
    @Current() user: Principal,
    @Param("id", ParseUUIDPipe) id: string,
    @Param("offerId", ParseUUIDPipe) offerId: string,
  ) {
    requireRider(user, id);
    const sql = this.db.sql;
    const order = await sql.begin(async (tx) => {
      // Check ownership and lock the queue row in one round trip. As in
      // expiry, lock the job before touching the offer. The snapshot can
      // become stale during a lock wait, so recheck state below.
      const [offer] = await tx`
        SELECT f.state, (
          SELECT j.order_id FROM "DispatchJob" j WHERE j.order_id = f.order_id
            AND f.state = 'PENDING' FOR UPDATE
        ) AS locked_job
        FROM "Offer" f JOIN "Actor" a ON a.id = f.rider_id AND a.role = 'RIDER'
        WHERE f.offer_id = ${offerId} AND f.rider_id = ${id}`;
      if (!offer) throw new NotFoundException("Offer not found");
      if (offer.state !== "PENDING")
        throw new ConflictException("Offer is no longer pending");
      if (!offer.locked_job)
        throw new ConflictException("Order already assigned");
      // A ping can expire while a competing worker holds the job lock.
      if (!(await this.locations.online(id)))
        throw new ConflictException("Send a new location before accepting");
      const [assigned] = await tx<Order[]>`
        WITH accepted AS (
          UPDATE "Offer" SET state = 'ACCEPTED', accepted_at = clock_timestamp()
          WHERE offer_id = ${offerId} AND rider_id = ${id} AND state = 'PENDING'
            AND expires_at > clock_timestamp() RETURNING order_id
        ), consumed AS (
          DELETE FROM "DispatchJob" j USING accepted a
          WHERE j.order_id = a.order_id RETURNING j.order_id
        )
        UPDATE "Order" o SET rider_id = ${id}, updated_at = clock_timestamp()
        FROM consumed c WHERE o.id = c.order_id AND status = 'READY' AND rider_id IS NULL
        RETURNING o.*`;
      if (!assigned)
        throw new ConflictException("Offer expired or order unavailable");
      return assigned;
    });
    await this.tracking.publishStatus(order);
    return { order_id: order.id, rider_id: id, offer_id: offerId };
  }
}
