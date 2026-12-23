import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Db } from "./core";
import { Locations } from "./locations";
import { GeoPoint } from "./dto";

type Job = GeoPoint & { order_id: string; offer_id: string | null };
type Tx = Prisma.TransactionClient;

@Injectable()
export class DispatchWorker {
  private readonly log = new Logger(DispatchWorker.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private running?: Promise<void>;

  constructor(
    private db: Db,
    private locations: Locations,
  ) {}

  onApplicationBootstrap() {
    this.schedule(0, 1);
  }

  async beforeApplicationShutdown() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule(delay: number, width: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.poll(width);
    }, delay);
  }

  // One idle poll per 200 ms. Drain backlogs with up to four parallel claims.
  private async poll(width: number) {
    const results = await Promise.allSettled(
      Array.from({ length: width }, () => this.claim()),
    );
    let busy = false;
    let failed = false;
    for (const result of results) {
      if (result.status === "rejected") {
        failed = true;
        this.log.error(result.reason);
      } else if (result.value) busy = true;
    }
    if (failed) this.schedule(1000, 1);
    else if (busy) this.schedule(0, 4);
    else this.schedule(200, 1);
  }

  private claim() {
    return this.db.$transaction(async (tx) => {
      // The durable queue row also serializes expiry with HTTP acceptance.
      const [job] = await tx.$queryRaw<Job[]>`
        SELECT j.order_id, r.lat, r.lng, f.offer_id
        FROM "DispatchJob" j
        JOIN "Order" o ON o.id = j.order_id
        JOIN "Actor" r ON r.id = o.restaurant_id
        LEFT JOIN "Offer" f ON f.order_id = j.order_id AND f.state = 'PENDING'
        WHERE j.due <= statement_timestamp() AND o.status = 'READY' AND o.rider_id IS NULL
        ORDER BY j.due, j.order_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`;
      if (!job) return false;
      if (job.offer_id) {
        // Release first, then claim the still-due job again to find the next rider.
        // This way no transaction ever holds slots on two distinct riders.
        const [expired] = await tx.$queryRaw<{ rider_id: string }[]>`
          UPDATE "Offer" SET state = 'EXPIRED'
          WHERE offer_id = ${job.offer_id} AND state = 'PENDING'
            AND expires_at <= clock_timestamp() RETURNING rider_id`;
        if (expired)
          await tx.actor.update({
            where: { id: expired.rider_id },
            data: { used: { decrement: 1 } },
          });
        return true;
      }

      // On a Redis outage move this search to the back of the queue.
      // Expiry uses only PostgreSQL and must continue releasing slots.
      const ids = await this.locations.nearest(job).catch((err) => {
        if (err instanceof ServiceUnavailableException) return [];
        throw err;
      });
      const rider = ids.length
        ? await this.reserve(tx, job.order_id, ids)
        : null;
      if (!rider) {
        await tx.$executeRaw`UPDATE "DispatchJob" SET due = clock_timestamp() + interval '1 second'
          WHERE order_id = ${job.order_id}`;
        return true;
      }
      const offer = await tx.offer.create({
        data: { order_id: job.order_id, rider_id: rider.id },
      });
      await tx.dispatchJob.update({
        where: { order_id: job.order_id },
        data: { due: offer.expires_at },
      });
      return true;
    });
  }

  private async reserve(tx: Tx, orderId: string, ids: string[]) {
    // Preserve GEOSEARCH's distance ranking among untried riders. After all
    // have timed out, retry least recently offered first, with a short cooldown.
    // Wait for the nearest rider's row and recheck capacity under the lock.
    const [rider] = await tx.$queryRaw<{ id: string }[]>`
      WITH candidate AS (
        SELECT a.id
        FROM unnest(${ids}::text[]) WITH ORDINALITY AS nearby(id, rank)
        JOIN "Actor" a ON a.id = nearby.id
        LEFT JOIN (
          SELECT rider_id, max(expires_at) last_timeout FROM "Offer"
          WHERE order_id = ${orderId} AND state = 'EXPIRED' GROUP BY rider_id
        ) past ON past.rider_id = a.id
        WHERE a.role = 'RIDER' AND a.used < a.capacity
          AND (last_timeout IS NULL OR last_timeout <= statement_timestamp() - interval '30 seconds')
        ORDER BY last_timeout NULLS FIRST, nearby.rank
        LIMIT 1 FOR NO KEY UPDATE OF a
      )
      UPDATE "Actor" a SET used = a.used + 1 FROM candidate
      WHERE a.id = candidate.id AND a.used < a.capacity
      RETURNING a.id`;
    return rider;
  }
}
