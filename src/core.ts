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
import { PrismaClient, Actor, Order } from "@prisma/client";
@Injectable()
export class Db extends PrismaClient {}
export const Current = createParamDecorator(
  (_, ctx) => ctx.switchToHttp().getRequest().actor,
);
@Injectable()
export class Auth implements CanActivate {
  constructor(
    private jwt: JwtService,
    private db: Db,
  ) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    let sub: string;
    try {
      const token = /^Bearer (\S+)$/i.exec(
        req.headers.authorization || "",
      )?.[1];
      if (!token) throw Error();
      const payload = this.jwt.verify(token, { algorithms: ["HS256"] });
      if (typeof payload.sub !== "string" || !payload.exp) throw Error();
      sub = payload.sub;
    } catch {
      throw new UnauthorizedException();
    }
    req.actor = await this.db.actor.findUnique({ where: { id: sub } });
    if (!req.actor) throw new UnauthorizedException();
    return true;
  }
}
export function authorize(
  actor: Actor,
  order: Order | null,
): asserts order is Order {
  if (!order) throw new NotFoundException();
  if (
    actor.role !== "ADMIN" &&
    ![order.customer_id, order.restaurant_id, order.rider_id].includes(actor.id)
  )
    throw new ForbiddenException();
}
