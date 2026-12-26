import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import Redis from "ioredis";
import { GeoPoint } from "./dto";

const geo = "tomato:{riders}:geo";
const prefix = "tomato:{riders}:position:";

// Store only the last fix. Both the coordinates and the online TTL change atomically.
const ping = `
  redis.call("GEOADD", KEYS[1], ARGV[1], ARGV[2], ARGV[3])
  redis.call("SET", KEYS[2], ARGV[4], "EX", 60)
  return redis.call("PUBLISH", "movement:" .. ARGV[3], ARGV[4])
`;
const nearby = `
  local ids = redis.call("GEOSEARCH", KEYS[1], "FROMLONLAT", ARGV[1], ARGV[2],
                         "BYRADIUS", ARGV[3], "km", "ASC")
  local live = {}
  for _, id in ipairs(ids) do
    if redis.call("EXISTS", ARGV[4] .. id) == 1 then
      table.insert(live, id)
    end
  end
  return live
`;
// GEO members have no per-member TTL. A sweep is only for space reclamation.
// Checking presence and removing stale members in one script protects fresh pings.
const prune = `
  local page = redis.call("ZSCAN", KEYS[1], ARGV[1], "COUNT", 250)
  for i = 1, #page[2], 2 do
    local id = page[2][i]
    if redis.call("EXISTS", ARGV[2] .. id) == 0 then
      redis.call("ZREM", KEYS[1], id)
    end
  end
  return page[1]
`;

@Injectable()
export class Locations {
  private readonly redis: Redis;
  private readonly radius = Number(process.env.DISPATCH_RADIUS_KM ?? 5);
  private cursor = "0";
  private sweep?: NodeJS.Timeout;
  private readonly log = new Logger(Locations.name);

  constructor() {
    if (!process.env.REDIS_URL) throw Error("Configure REDIS_URL");
    if (!Number.isFinite(this.radius) || this.radius <= 0)
      throw Error("Invalid DISPATCH_RADIUS_KM");
    this.redis = new Redis(process.env.REDIS_URL, {
      lazyConnect: true,
      enableOfflineQueue: false,
      commandTimeout: 1200,
      connectTimeout: 3000,
      maxRetriesPerRequest: 1,
    });
    this.redis.on("error", (err) => this.log.warn(err.message));
  }

  async onModuleInit() {
    await this.redis.connect();
    this.sweep = setInterval(async () => {
      try {
        this.cursor = (await this.redis.eval(
          prune,
          1,
          geo,
          this.cursor,
          prefix,
        )) as string;
      } catch (err) {
        this.log.warn("Location sweep failed");
      }
    }, 2000);
  }

  onApplicationShutdown() {
    clearInterval(this.sweep);
    this.redis.disconnect();
  }

  private async request<T>(command: Promise<T>) {
    try {
      return await command;
    } catch (err) {
      this.log.warn(String(err));
      throw new ServiceUnavailableException("Location store unavailable");
    }
  }

  health() {
    return this.request(this.redis.ping());
  }

  async update(id: string, point: GeoPoint) {
    await this.request(
      this.redis.eval(
        ping,
        2,
        geo,
        prefix + id,
        point.lng,
        point.lat,
        id,
        JSON.stringify(point),
      ),
    );
  }

  async supportRetryAfter(actorId: string) {
    return this.request(
      this.redis.eval(
        `local count = redis.call("INCR", KEYS[1])
       if count == 1 then redis.call("EXPIRE", KEYS[1], 60) end
       if count > 10 then return math.max(1, redis.call("TTL", KEYS[1])) end
       return 0`,
        1,
        "tomato:support:" + actorId,
      ) as Promise<number>,
    );
  }

  async online(id: string) {
    return (await this.request(this.redis.exists(prefix + id))) === 1;
  }

  async nearest(point: GeoPoint) {
    return (await this.request(
      this.redis.eval(
        nearby,
        1,
        geo,
        point.lng,
        point.lat,
        this.radius,
        prefix,
      ),
    )) as string[];
  }
}
