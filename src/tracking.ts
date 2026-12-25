import {
  Injectable,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Req,
  Res,
  UseGuards,
  ForbiddenException,
  NotFoundException,
  OnModuleInit,
  OnApplicationShutdown,
} from "@nestjs/common";
import { ApiBearerAuth, ApiProduces, ApiTags } from "@nestjs/swagger";
import { Request, Response } from "express";
import Redis from "ioredis";
import { Order } from "@prisma/client";
import { Auth, Current, Db, Principal } from "./core";

export type Point = { lat: number; lng: number };
function distance(a: Point, b: Point) {
  const rad = Math.PI / 180,
    lat = (b.lat - a.lat) * rad,
    lng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(lat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(lng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
export function eta(
  order: Pick<Order, "status" | "delivery">,
  rider: Point | null,
  restaurant: Point,
): number | null {
  if (order.status === "DELIVERED") return 0;
  if (!rider || !["READY", "PICKED_UP"].includes(order.status)) return null;
  const destination = order.delivery as Point;
  const km =
    order.status === "PICKED_UP"
      ? distance(rider, destination)
      : distance(rider, restaurant) + distance(restaurant, destination);
  return Math.max(
    60,
    Math.ceil(((km * 1.3) / 22) * 3600) +
      (order.status === "PICKED_UP" ? 0 : 180),
  );
}
@Injectable()
export class Tracking implements OnModuleInit, OnApplicationShutdown {
  private pub = new Redis(process.env.REDIS_URL!, { lazyConnect: true });
  private sub = new Redis(process.env.REDIS_URL!, { lazyConnect: true });
  private listeners = new Map<string, Set<(event: any) => void>>();
  private restaurants = new Map<string, Promise<Point>>();
  constructor(private db: Db) {}
  async onModuleInit() {
    await Promise.all([this.pub.connect(), this.sub.connect()]);
    await this.sub.psubscribe("track:*");
    this.sub.on("pmessage", (_, channel, payload) => {
      let event: any;
      try {
        event = JSON.parse(payload);
      } catch {
        return;
      }
      for (const listener of this.listeners.get(channel.slice(6)) ?? [])
        listener(event);
    });
  }
  async onApplicationShutdown() {
    this.pub.disconnect();
    this.sub.disconnect();
  }
  subscribe(id: string, listener: (event: any) => void) {
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(id);
    };
  }
  async publish(id: string, event: any) {
    await this.pub.publish("track:" + id, JSON.stringify(event));
  }
  async riderPosition(id: string): Promise<Point | null> {
    const raw = await this.pub.get("tomato:{riders}:position:" + id);
    return raw ? JSON.parse(raw) : null;
  }
  private restaurant(id: string): Promise<Point> {
    let point = this.restaurants.get(id);
    if (!point) {
      if (this.restaurants.size >= 2048)
        this.restaurants.delete(this.restaurants.keys().next().value!);
      point = this.db.sql<Point[]>`SELECT lat, lng FROM "Actor" WHERE id = ${id}`
        .then(([value]) => value)
        .catch((error) => {
          this.restaurants.delete(id);
          throw error;
        });
      this.restaurants.set(id, point);
    }
    return point;
  }
  async snapshot(
    order: Pick<
      Order,
      "id" | "status" | "rider_id" | "restaurant_id" | "delivery"
    >,
  ) {
    const restaurant = await this.restaurant(order.restaurant_id);
    const position = order.rider_id
      ? await this.riderPosition(order.rider_id)
      : null;
    return {
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id,
      location: position,
      eta_seconds: eta(order, position, restaurant),
    };
  }
  async location(riderId: string, point: Point) {
    const orders = await this.db.sql<Pick<Order, "id" | "status" | "delivery" | "restaurant_id">[]>`
      SELECT id, status, delivery, restaurant_id FROM "Order"
      WHERE rider_id = ${riderId} AND status IN ('READY', 'PICKED_UP')`;
    await Promise.all(
      orders.map(async (order) =>
        this.publish(order.id, {
          type: "location",
          order_id: order.id,
          status: order.status,
          location: point,
          eta_seconds: eta(
            order,
            point,
            await this.restaurant(order.restaurant_id),
          ),
        }),
      ),
    );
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
  @ApiProduces("text/event-stream")
  async stream(
    @Current() actor: Principal,
    @Param("id", ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const order = await this.db.orderById(id);
    if (!order) throw new NotFoundException();
    if (actor.role !== "ADMIN" && actor.id !== order.customer_id)
      throw new ForbiddenException();
    // Register first and buffer events until the initial snapshot is written.
    // A status change during the database read will then follow the snapshot.
    const buffered: any[] = [];
    let ready = false;
    const send = (event: any) => {
      if (!res.destroyed)
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const unsubscribe = this.tracking.subscribe(id, (event) =>
      ready ? send(event) : buffered.push(event),
    );
    let snapshot: any;
    try {
      snapshot = await this.tracking.snapshot(order);
    } catch (error) {
      unsubscribe();
      throw error;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const heartbeat = setInterval(() => {
      if (!res.destroyed) res.write(": heartbeat\n\n");
    }, 15000);
    const close = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on("close", close);
    send({ type: "snapshot", ...snapshot });
    ready = true;
    for (const event of buffered) send(event);
  }
}
