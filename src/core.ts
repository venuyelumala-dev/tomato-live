import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  createParamDecorator,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { Actor, Order, Role } from "@prisma/client";
import postgres from "postgres";

@Injectable()
export class Db {
  // One bounded connection pool for HTTP requests and the queue worker.
  readonly sql = postgres(process.env.DATABASE_URL!, {
    max: 8,
    // Verify the provider certificate as well as encrypting the connection.
    ...(new URL(process.env.DATABASE_URL!).hostname.endsWith(".neon.tech")
      ? { ssl: { rejectUnauthorized: true } }
      : {}),
    connection: { timezone: "UTC" },
  });

  async orderById(id: string): Promise<Order | null> {
    const [order] = await this.sql<Order[]>`SELECT * FROM "Order" WHERE id = ${id}`;
    return order ?? null;
  }

  async onApplicationShutdown() {
    await this.sql.end({ timeout: 5 });
  }
}
export type Principal = Pick<Actor, "id" | "role">;
export const Current = createParamDecorator(
  (_, ctx) => ctx.switchToHttp().getRequest().actor,
);
@Injectable()
export class SignedIdentity implements CanActivate {
  constructor(private jwt: JwtService) {}

  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    try {
      const token = /^Bearer (\S+)$/i.exec(
        req.headers.authorization || "",
      )?.[1];
      if (!token) throw Error();
      const { sub, exp, role } = this.jwt.verify(token, {
        algorithms: ["HS256"],
      });
      if (
        typeof sub !== "string" ||
        !exp ||
        !Object.values(Role).includes(role)
      )
        throw Error();
      req.actor = { id: sub, role };
    } catch {
      throw new UnauthorizedException();
    }
    return true;
  }
}

@Injectable()
export class Auth implements CanActivate {
  constructor(
    private signed: SignedIdentity,
    private db: Db,
  ) {}
  async canActivate(ctx: ExecutionContext) {
    this.signed.canActivate(ctx);
    const { actor } = ctx.switchToHttp().getRequest();
    const [current] = await this.db.sql`SELECT role FROM "Actor" WHERE id = ${actor.id}`;
    if (current?.role !== actor.role) throw new UnauthorizedException();
    return true;
  }
}
export function authorize(
  actor: Principal,
  order: Order | null,
): asserts order is Order {
  if (!order) throw new NotFoundException();
  if (
    actor.role !== "ADMIN" &&
    ![order.customer_id, order.restaurant_id, order.rider_id].includes(actor.id)
  )
    throw new ForbiddenException();
}
