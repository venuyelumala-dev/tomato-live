import {
  Injectable,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Res,
  UseGuards,
  ForbiddenException,
  NotFoundException,
  OnModuleInit,
  OnApplicationShutdown,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from "@nestjs/swagger";
import { Response } from "express";
import Redis from "ioredis";
import { Order } from "@prisma/client";
import { Auth, Current, Db, Principal } from "./core";

type State = Pick<Order, "status" | "rider_id" | "route_id" | "route_stop">;
type TrackedOrder = Pick<Order, "id" | "restaurant_id" | "delivery"> & State;
type Notification = State | Point | { refresh: true };
type Listener = (event: Notification) => void;
export type Point = { lat: number; lng: number };
export function distance(a: Point, b: Point) {
  const rad = Math.PI / 180,
    lat = (b.lat - a.lat) * rad,
    lng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(lat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(lng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}
export function eta(
  order: Pick<Order, "status" | "delivery">,
  rider: Point | null,
  restaurant: Point,
  via?: Point,
): number | null {
  if (order.status === "DELIVERED") return 0;
  if (!rider || !["READY", "PICKED_UP"].includes(order.status)) return null;
  const destination = order.delivery as Point;
  const km =
    order.status === "PICKED_UP"
      ? via
        ? distance(rider, via) + distance(via, destination)
        : distance(rider, destination)
      : distance(rider, restaurant) + distance(restaurant, destination);
  return Math.max(
    60,
    Math.ceil(((km * 1.3) / 22) * 3600) +
      (via ? 60 : 0) +
      (order.status === "PICKED_UP" ? 0 : 180),
  );
}
@Injectable()
export class Tracking implements OnModuleInit, OnApplicationShutdown {
  private pub = new Redis(process.env.REDIS_URL!, { lazyConnect: true });
  private sub = new Redis(process.env.REDIS_URL!, { lazyConnect: true });
  private listeners = new Map<string, Set<Listener>>();
  private restaurants = new Map<string, Promise<Point>>();
  constructor(private db: Db) {}
  async onModuleInit() {
    await Promise.all([this.pub.connect(), this.sub.connect()]);
    this.sub.on("pmessage", (_, channel, payload) => {
      const listeners = this.listeners.get(channel);
      if (!listeners) return;
      let event: Notification;
      try {
        event = JSON.parse(payload);
      } catch {
        return;
      }
      for (const listener of listeners) listener(event);
    });
    await this.sub.psubscribe("track:*", "movement:*", "route:*");
  }
  async onApplicationShutdown() {
    this.pub.disconnect();
    this.sub.disconnect();
  }
  subscribe(channel: string, listener: Listener) {
    const set = this.listeners.get(channel) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(channel, set);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(channel);
    };
  }
  async publishStatus({
    id,
    status,
    rider_id,
    route_id,
    route_stop,
  }: State & { id: string }) {
    const event = this.pub.publish(
      "track:" + id,
      JSON.stringify({ status, rider_id, route_id, route_stop }),
    );
    if (route_id && route_stop === 1 && status === "DELIVERED") {
      // Invalidate the remaining stop's ETA immediately. Its subscriber
      // recomputes its own snapshot without receiving the other order.
      await Promise.all([
        event,
        this.pub.publish(
          "route:" + route_id,
          JSON.stringify({ refresh: true }),
        ),
      ]);
    } else await event;
  }
  async riderPosition(id: string): Promise<Point | null> {
    const raw = await this.pub.get("tomato:{riders}:position:" + id);
    return raw ? JSON.parse(raw) : null;
  }
  positionTTL(id: string) {
    return this.pub.pttl("tomato:{riders}:position:" + id);
  }
  private restaurant(id: string): Promise<Point> {
    let point = this.restaurants.get(id);
    if (!point) {
      if (this.restaurants.size >= 2048)
        this.restaurants.delete(this.restaurants.keys().next().value!);
      point = this.db.sql<
        Point[]
      >`SELECT lat, lng FROM "Actor" WHERE id = ${id}`
        .then(([value]) => value)
        .catch((error) => {
          this.restaurants.delete(id);
          throw error;
        });
      this.restaurants.set(id, point);
    }
    return point;
  }
  async snapshot(order: TrackedOrder, point?: Point) {
    const restaurant = await this.restaurant(order.restaurant_id);
    const position =
      order.rider_id && ["READY", "PICKED_UP"].includes(order.status)
        ? (point ?? (await this.riderPosition(order.rider_id)))
        : null;
    // Account for a preceding drop without exposing its address or order ID.
    let via: Point | undefined;
    if (order.route_stop === 2 && order.status === "PICKED_UP") {
      const [first] = await this.db.sql`SELECT delivery FROM "Order"
        WHERE route_id=${order.route_id} AND route_stop=1 AND status='PICKED_UP'`;
      via = first?.delivery as Point | undefined;
    }
    return {
      order_id: order.id,
      route_stop: order.route_stop,
      stops_before: via ? 1 : 0,
      status: order.status,
      rider_id: order.rider_id,
      location: position,
      eta_seconds: eta(order, position, restaurant, via),
    };
  }
}
@ApiTags("Tracking")
@ApiBearerAuth()
@Controller("api/orders")
export class TrackingController {
  constructor(
    private db: Db,
    private tracking: Tracking,
  ) {}
  @Get(":id/track")
  @UseGuards(Auth)
  @ApiOperation({
    summary: "Stream the customer's order, location and ETA with SSE",
    description:
      "Use a streaming client with a Bearer header. The stream starts with snapshot, then emits status and location events. Reconnect for a fresh snapshot. An expired location clears the ETA. A shared-route handoff refreshes status even when the order stays PICKED_UP.",
  })
  @ApiOkResponse({
    description: "Live stream with 15-second heartbeat comments.",
    content: {
      "text/event-stream": {
        schema: { type: "string" },
        example:
          'event: snapshot\ndata: {"type":"snapshot","order_id":"a99cf021-0710-441e-8735-fdbfa85696d3","status":"READY","rider_id":null,"location":null,"eta_seconds":null,"route_stop":null,"stops_before":0}\n\n',
      },
    },
  })
  async stream(
    @Current() actor: Principal,
    @Param("id", ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    // Subscribe before reading, but never send data before ownership checks.
    const pending: State[] = [];
    let current: TrackedOrder | undefined;
    let closed = false;
    let unsubscribeRider: (() => void) | undefined;
    let unsubscribeRoute: (() => void) | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    const send = (type: string, data: object) => {
      if (!closed && !res.destroyed)
        res.write(
          `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
        );
    };
    let start!: () => void;
    let queue = new Promise<void>((resolve) => {
      start = resolve;
    });
    // Redis is authoritative. A new subscriber may be seeing a 59-second-old
    // fix. Check its remaining lifetime, then defer further checks until silence.
    let expiry: NodeJS.Timeout | undefined;
    const watch = (state: TrackedOrder, delay: number) => {
      if (closed || current !== state || !state.rider_id) return;
      clearTimeout(expiry);
      expiry = setTimeout(
        () => {
          queue = queue
            .then(async () => {
              if (closed || current !== state || !state.rider_id) return;
              const ttl = await this.tracking.positionTTL(state.rider_id);
              if (ttl > 0) return watch(state, ttl);
              const snapshot = await this.tracking.snapshot(state);
              if (closed || current !== state) return;
              if (snapshot.location) return watch(state, 1);
              send("location", snapshot);
            })
            .catch(() => {
              res.destroy();
            });
        },
        Math.max(1, delay),
      );
    };
    const enqueue = (state: TrackedOrder, point?: Point) => {
      queue = queue
        .then(async () => {
          if (closed) return;
          // A dropped Pub/Sub message must never expose a rider's next trip.
          if (
            point ||
            (state.route_stop === 2 && state.status === "PICKED_UP")
          ) {
            const active = await this.db.orderById(id);
            if (
              !active ||
              active.rider_id !== state.rider_id ||
              !["READY", "PICKED_UP"].includes(active.status)
            )
              return;
          }
          const snapshot = await this.tracking.snapshot(state, point);
          send(point ? "location" : "status", snapshot);
          if (snapshot.location && state.rider_id)
            watch(
              state,
              point ? 60000 : await this.tracking.positionTTL(state.rider_id),
            );
        })
        .catch(() => {
          res.destroy();
        });
    };
    const bind = (state: TrackedOrder) => {
      clearTimeout(expiry);
      unsubscribeRider?.();
      unsubscribeRoute?.();
      current = state;
      if (
        state.status === "PICKED_UP" &&
        state.route_stop === 2 &&
        state.route_id
      ) {
        unsubscribeRoute = this.tracking.subscribe(
          "route:" + state.route_id,
          (event) => {
            if ("refresh" in event) enqueue(state);
          },
        );
      }
      if (state.rider_id && ["READY", "PICKED_UP"].includes(state.status)) {
        unsubscribeRider = this.tracking.subscribe(
          "movement:" + state.rider_id,
          (event) => {
            if ("lat" in event) enqueue(state, event);
          },
        );
      }
    };
    const update = (event: State) => {
      if (!current) return;
      // Concurrent HTTP responses can publish commits out of sequence.
      const sequence = [
        "PLACED",
        "ACCEPTED",
        "READY",
        "PICKED_UP",
        "DELIVERED",
        "CANCELLED",
      ];
      if (
        sequence.indexOf(event.status) < sequence.indexOf(current.status) ||
        (current.rider_id && !event.rider_id)
      )
        return;
      const next = { ...current, ...event };
      bind(next);
      enqueue(next);
    };
    const unsubscribe = this.tracking.subscribe("track:" + id, (event) => {
      if ("status" in event) current ? update(event) : pending.push(event);
    });
    const close = () => {
      closed = true;
      start();
      clearInterval(heartbeat);
      clearTimeout(expiry);
      unsubscribe();
      unsubscribeRider?.();
      unsubscribeRoute?.();
    };
    res.once("close", close);
    try {
      const latest = await this.db.orderById(id);
      if (!latest) throw new NotFoundException();
      if (actor.role !== "ADMIN" && actor.id !== latest.customer_id)
        throw new ForbiddenException();
      if (closed) return;
      bind(latest);
      for (const state of pending) update(state);
      const snapshot = await this.tracking.snapshot(latest);
      if (closed) return;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      send("snapshot", snapshot);
      if (snapshot.location && latest.rider_id)
        watch(latest, await this.tracking.positionTTL(latest.rider_id));
      if (closed) return;
      start();
      heartbeat = setInterval(() => {
        if (!res.destroyed) res.write(": heartbeat\n\n");
      }, 15000);
    } catch (error) {
      close();
      throw error;
    }
  }
}
