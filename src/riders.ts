import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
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
import { Tracking } from "./tracking";
import { GeoPoint } from "./dto";
import { Locations } from "./locations";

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

function requireRider(user: Principal, id: string) {
  if (user.role !== "RIDER" || id !== user.id) throw new ForbiddenException();
}

@ApiTags("Riders")
@ApiBearerAuth()
@UseGuards(SignedIdentity)
@Controller("api/riders/:id")
export class Riders {
  constructor(
    private db: Db,
    private locations: Locations,
    private tracking: Tracking,
  ) {}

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
    await this.tracking.location(id, point);
    return { ok: true };
  }

  @Get("offers")
  @ApiOperation({
    summary: "List pending offers before their 30-second deadline",
  })
  @ApiOkResponse({ type: OfferList })
  async offers(
    @Current() user: Principal,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    requireRider(user, id);
    const offers = await this.db.$queryRaw<OfferRef[]>`
      SELECT f.offer_id, f.order_id FROM "Offer" f
      JOIN "Actor" a ON a.id = f.rider_id AND a.role = 'RIDER'
      WHERE f.rider_id = ${id} AND state = 'PENDING' AND expires_at > clock_timestamp()
      ORDER BY expires_at, offer_id`;
    return { offers };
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
    const offer = await this.db.offer.findUnique({
      where: { offer_id: offerId, rider_id: id, rider: { role: "RIDER" } },
    });
    if (!offer) throw new NotFoundException("Offer not found");
    if (offer.state !== "PENDING")
      throw new ConflictException("Offer is no longer pending");
    if (!(await this.locations.online(id)))
      throw new ConflictException("Send a new location before accepting");

    const orderId = offer.order_id;
    const assigned = await this.db.$transaction(async (tx) => {
      // Acquire the same queue row as the worker before touching the offer.
      // Recheck the actual database clock *after* waiting for that lock.
      const jobs = await tx.$queryRaw<{ order_id: string }[]>`
        SELECT order_id FROM "DispatchJob" WHERE order_id = ${orderId} FOR UPDATE`;
      if (!jobs.length) throw new ConflictException("Order already assigned");
      const changed = await tx.$executeRaw`
        UPDATE "Offer" SET state = 'ACCEPTED'
        WHERE offer_id = ${offerId} AND rider_id = ${id} AND state = 'PENDING'
          AND expires_at > clock_timestamp()`;
      if (changed !== 1)
        throw new ConflictException("Offer expired or already accepted");
      const assigned = await tx.order.updateMany({
        where: { id: orderId, status: "READY", rider_id: null },
        data: { rider_id: id },
      });
      if (!assigned.count)
        throw new ConflictException("Order no longer available");
      // The reservation becomes an active delivery. It still consumes exactly one slot.
      await tx.dispatchJob.delete({ where: { order_id: orderId } });
      return { order_id: orderId, rider_id: id, offer_id: offerId };
    });
    const order = await this.db.order.findUniqueOrThrow({
      where: { id: orderId },
    });
    await this.tracking.publish(orderId, {
      type: "status",
      ...(await this.tracking.snapshot(order)),
    });
    return assigned;
  }
}
