import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { Db } from "./core";
import { Locations } from "./locations";
import { GeoPoint } from "./dto";

type Job = GeoPoint & {
  order_id: string;
  restaurant_id: string;
  offer_id: string | null;
  aged: boolean;
};

type Search = { job: Job; ids: string[]; demand: number };
export function surge(demand: number, online: number) {
  return demand > online;
}

// Preserve due order after five seconds. Otherwise, scarce pickup areas get
// first access to overlapping rider pools. Never reorder a rider distance list.
export function comparePressure(a: Search, b: Search) {
  if (a.job.aged || b.job.aged) return Number(b.job.aged) - Number(a.job.aged);
  return (
    Math.max(1, b.demand / b.ids.length) - Math.max(1, a.demand / a.ids.length)
  );
}

@Injectable()
export class DispatchWorker {
  private readonly log = new Logger(DispatchWorker.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private running?: Promise<void>;
  private idle = false;
  private wakeRequested = false;

  constructor(
    private db: Db,
    private locations: Locations,
  ) {}

  onApplicationBootstrap() {
    this.schedule(0);
  }

  async beforeApplicationShutdown() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  // A commit can land while a poll is reading an older snapshot. Remember
  // that signal, but never run two local polls or interrupt error backoff.
  notifyReady() {
    if (this.stopped) return;
    this.wakeRequested = true;
    if (this.idle) {
      clearTimeout(this.timer);
      this.schedule(0);
    }
  }

  private schedule(delay: number, idle = false) {
    if (this.stopped) return;
    this.idle = idle;
    this.timer = setTimeout(() => {
      this.idle = false;
      this.wakeRequested = false;
      this.running = this.poll();
    }, delay);
  }

  private async poll() {
    try {
      // Read a bounded page without holding locks during Redis calls. Every
      // write below must re-claim a still-due job before changing anything.
      const jobs = await this.db.sql<Job[]>`
        SELECT j.order_id, o.restaurant_id, r.lat, r.lng, f.offer_id,
          j.created_at <= (statement_timestamp() AT TIME ZONE 'UTC') - interval '5 seconds' AS aged
        FROM "DispatchJob" j
        JOIN "Order" o ON o.id = j.order_id
        JOIN "Actor" r ON r.id = o.restaurant_id
        LEFT JOIN "Offer" f ON f.order_id = j.order_id AND f.state = 'PENDING'
        WHERE j.due <= statement_timestamp() AND o.status = 'READY' AND o.rider_id IS NULL
        ORDER BY j.due, j.order_id LIMIT 64`;
      if (jobs.length) await this.dispatch(jobs);
      if (jobs.length || this.wakeRequested) this.schedule(0);
      else this.schedule(200, true);
    } catch (err) {
      this.log.error(err);
      this.schedule(1000);
    }
  }

  private async dispatch(jobs: Job[]) {
    const sql = this.db.sql;
    const searches = new Map<string, Promise<string[]>>();
    const empty: string[] = [];
    const expiring = jobs.filter((j) => j.offer_id);
    const waiting = jobs.filter((j) => !j.offer_id);
    for (const job of waiting) {
      if (!searches.has(job.restaurant_id)) {
        searches.set(
          job.restaurant_id,
          this.locations.nearest(job).catch((err) => {
            if (err instanceof ServiceUnavailableException) return [];
            throw err;
          }),
        );
      }
    }

    // Count only active dispatch jobs (including unanswered offers), never
    // historical deliveries. Query once per page, concurrently with Redis.
    const counts = waiting.length
      ? await sql<{ restaurant_id: string; n: number }[]>`
      SELECT o.restaurant_id, count(*)::int AS n FROM "DispatchJob" j
      JOIN "Order" o ON o.id = j.order_id
      WHERE o.restaurant_id = ANY(${sql.array([...searches.keys()])}::text[])
      GROUP BY o.restaurant_id`
      : [];
    const demand = new Map(counts.map((row) => [row.restaurant_id, row.n]));
    const candidates: Search[] = [];
    for (const job of waiting) {
      const ids = await searches.get(job.restaurant_id)!;
      if (ids.length)
        candidates.push({
          job,
          ids,
          demand: demand.get(job.restaurant_id) ?? 1,
        });
      else empty.push(job.order_id);
    }
    const work = expiring.map((job) => () => this.expire(job));
    for (const item of candidates.sort(comparePressure)) {
      work.push(() =>
        this.reserveAndOffer(item.job.order_id, item.ids, item.demand),
      );
    }
    // Leave pool capacity for HTTP traffic. Deadline checks remain in SQL.
    const queue = work.values();
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (const claim of queue) await claim();
      }),
    );
    if (empty.length) {
      const sql = this.db.sql;
      await sql`
        WITH waiting AS (
          SELECT order_id FROM "DispatchJob"
          WHERE order_id = ANY(${sql.array(empty)}::text[]) AND due <= statement_timestamp()
          ORDER BY order_id FOR UPDATE SKIP LOCKED
        )
        UPDATE "DispatchJob" j SET due = clock_timestamp() + interval '1 second'
        FROM waiting w WHERE j.order_id = w.order_id`;
    }
  }

  private async expire(job: Job) {
    // Keep the job due for the next search. Only the winner can release the slot.
    await this.db.sql`
      WITH locked AS (
        SELECT order_id FROM "DispatchJob" WHERE order_id = ${job.order_id}
          AND due <= statement_timestamp() FOR UPDATE SKIP LOCKED
      ), expired AS (
        UPDATE "Offer" f SET state = 'EXPIRED' FROM locked j
        WHERE f.order_id = j.order_id AND f.offer_id = ${job.offer_id}
          AND f.state = 'PENDING' AND f.expires_at <= clock_timestamp()
        RETURNING f.rider_id
      )
      UPDATE "Actor" a SET used = used - 1 FROM expired e WHERE a.id = e.rider_id`;
  }

  private async reserveAndOffer(
    orderId: string,
    ids: string[],
    demand: number,
  ) {
    // Preserve GEOSEARCH's distance ranking among untried riders. After all
    // have timed out, retry least recently offered first, with a short cooldown.
    // Wait for the nearest rider's row and recheck capacity under the lock.
    // Pipe each RETURNING row directly to the next write. The job stays
    // locked but we only need one round trip to reserve, offer and schedule.
    const sql = this.db.sql;
    await sql`
      WITH locked AS (
        SELECT order_id,created_at FROM "DispatchJob" WHERE order_id = ${orderId}
          AND due <= statement_timestamp() FOR UPDATE SKIP LOCKED
      ), candidate AS (
        SELECT a.id, nearby.rank::int AS rank
        FROM unnest(${sql.array(ids)}::text[]) WITH ORDINALITY AS nearby(id, rank)
        JOIN "Actor" a ON a.id = nearby.id
        LEFT JOIN (
          SELECT rider_id, max(expires_at) last_timeout FROM "Offer"
          WHERE order_id = ${orderId} AND state = 'EXPIRED' GROUP BY rider_id
        ) past ON past.rider_id = a.id
        WHERE EXISTS (SELECT 1 FROM locked) AND a.role = 'RIDER' AND a.used < a.capacity
          AND (last_timeout IS NULL OR last_timeout <= statement_timestamp() - interval '30 seconds')
        ORDER BY last_timeout NULLS FIRST, nearby.rank
        LIMIT 1 FOR NO KEY UPDATE OF a
      ), reserved AS (
        UPDATE "Actor" a SET used = a.used + 1 FROM candidate
        WHERE a.id = candidate.id AND a.used < a.capacity
        RETURNING a.id,candidate.rank
      ), offered AS (
        INSERT INTO "Offer" (offer_id,order_id,rider_id,open_orders,nearby_count,rider_rank,ready_at)
        SELECT ${randomUUID()}, ${orderId}, reserved.id, ${demand}, ${ids.length}, reserved.rank, locked.created_at
        FROM reserved CROSS JOIN locked
        RETURNING expires_at
      )
      UPDATE "DispatchJob" SET due = COALESCE(
        (SELECT expires_at FROM offered), clock_timestamp() +
          ${surge(demand, ids.length) ? 500 : 1000}::integer * interval '1 millisecond'
      ) WHERE order_id IN (SELECT order_id FROM locked)`;
  }
}
