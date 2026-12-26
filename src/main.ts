import "reflect-metadata";
import { NextFunction, Request, Response } from "express";
import {
  Controller,
  Get,
  Post,
  Body,
  Module,
  ValidationPipe,
  HttpException,
  HttpStatus,
  NotFoundException,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { createSecretKey, randomUUID } from "node:crypto";
import { Role } from "@prisma/client";
import { Auth, Db, SignedIdentity } from "./core";
import { DispatchWorker } from "./dispatch";
import { Locations } from "./locations";
import { SupportController, SupportTools } from "./support";
import { Tracking, TrackingController } from "./tracking";
import { Riders } from "./riders";
import { Orders } from "./orders";
import { Payments } from "./payments";
import { Actors } from "./dto";
import { DispatchExplainer } from "./ops";

if ((process.env.JWT_SECRET?.length ?? 0) < 32 || !process.env.WEBHOOK_SECRET)
  throw Error("Configure JWT_SECRET (32+ characters) and WEBHOOK_SECRET");
@Controller()
class Setup {
  constructor(
    private db: Db,
    private jwt: JwtService,
    private locations: Locations,
  ) {}
  @Get("health")
  async health() {
    await Promise.all([this.db.sql`SELECT 1`, this.locations.health()]);
    return { ok: true };
  }
  @Post("api/eval/actors")
  async actors(@Body() input: Actors) {
    if (process.env.EVAL_ENABLED !== "true") throw new NotFoundException();
    const make = (role: Role, n: number) =>
      Array.from({ length: n }, () => ({
        role,
        id: randomUUID(),
        lat: input.near.lat,
        lng: input.near.lng,
        capacity: role === "RIDER" ? input.rider_capacity : null,
      }));
    const data = [
      ...make("RIDER", input.riders),
      ...make("CUSTOMER", input.customers),
      ...make("RESTAURANT", input.restaurants),
    ];
    if (data.length) {
      const sql = this.db.sql;
      await sql`INSERT INTO "Actor" ${sql(data, "id", "role", "lat", "lng", "capacity")}`;
    }
    const tokens = (role: Role) =>
      data
        .filter((a) => a.role === role)
        .map(({ id, capacity }) => ({
          id,
          capacity: capacity ?? undefined,
          token: this.jwt.sign({ sub: id, role }),
        }));
    return {
      riders: tokens("RIDER"),
      restaurants: tokens("RESTAURANT"),
      customers: tokens("CUSTOMER"),
    };
  }
}
@Module({
  imports: [
    JwtModule.register({
      // Parse the HS256 key once. Each request still verifies its signature and expiry.
      secret: createSecretKey(Buffer.from(process.env.JWT_SECRET!)),
      signOptions: { expiresIn: "24h" },
    }),
  ],
  controllers: [
    Setup,
    Orders,
    Payments,
    Riders,
    TrackingController,
    SupportController,
    DispatchExplainer,
  ],
  providers: [
    Db,
    SignedIdentity,
    Auth,
    Locations,
    DispatchWorker,
    Tracking,
    SupportTools,
  ],
})
class App {}
async function start() {
  const app = await NestFactory.create(App, { rawBody: true });
  app.enableShutdownHooks();
  // Separate application time (including guards) from transit and proxy delay.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const started = performance.now();
    const json = res.json;
    res.json = function (body) {
      res.setHeader(
        "Server-Timing",
        "app;dur=" + (performance.now() - started).toFixed(2),
      );
      return json.call(res, body);
    };
    next();
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters({
    catch(err: unknown, host) {
      const status = err instanceof HttpException ? err.getStatus() : 500;
      const detail = err instanceof HttpException ? err.getResponse() : null;
      if (status === 500) console.error(err);
      const message =
        typeof detail === "string"
          ? detail
          : detail && "message" in detail
            ? detail.message
            : "Internal error";
      host
        .switchToHttp()
        .getResponse()
        .status(status)
        .json({
          error: {
            code: HttpStatus[status],
            message: Array.isArray(message) ? message.join(", ") : message,
          },
        });
    },
  });
  SwaggerModule.setup(
    "docs",
    app,
    SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle("Tomato Live")
        .setVersion("1")
        .addBearerAuth()
        .build(),
    ),
  );
  await app.listen(Number(process.env.PORT || 3000), "0.0.0.0");
}
start();
