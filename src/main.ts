import "reflect-metadata";
import { static as serveStatic } from "express";
import { resolve } from "node:path";
import {
  ApiCreatedResponse,
  ApiExcludeController,
  ApiOperation,
} from "@nestjs/swagger";
import {
  Headers,
  Param,
  ParseUUIDPipe,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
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
import { createHmac, createSecretKey, randomUUID } from "node:crypto";
import { Role } from "@prisma/client";
import { Auth, Db, SignedIdentity } from "./core";
import { DispatchWorker } from "./dispatch";
import { Locations } from "./locations";
import { SupportController, SupportTools } from "./support";
import { Tracking, TrackingController } from "./tracking";
import { Routes } from "./routes";
import { DispatchReceipt } from "./receipt";
import { Riders } from "./riders";
import { Orders } from "./orders";
import { Payments } from "./payments";
import { Actors } from "./dto";
import { ActorSessions, ErrorEnvelope } from "./responses";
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
  @ApiOperation({
    summary:
      "Issue temporary customer, restaurant and rider JWTs when evaluation is enabled",
  })
  @ApiCreatedResponse({ type: ActorSessions })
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
@ApiExcludeController()
@Controller()
class Storefront {
  constructor(
    private db: Db,
    private jwt: JwtService,
    private setup: Setup,
  ) {}

  @Get()
  home(@Res() response: Response) {
    response.sendFile(resolve("public/index.html"));
  }

  @Post("api/demo/session")
  async session() {
    // Synthetic coordinates keep each walkthrough separate from benchmark riders.
    const near = {
      lat: 40 + Math.random() * 10,
      lng: Math.random() * 300 - 150,
    };
    const {
      customers: [customer],
      restaurants: [restaurant],
      riders: [rider],
    } = await this.setup.actors({
      near,
      customers: 1,
      restaurants: 1,
      riders: 1,
      rider_capacity: 2,
    });
    const ticket = this.jwt.sign({
      purpose: "demo-payment",
      customer: customer.id,
      restaurant: restaurant.id,
    });
    return { customer, restaurant, rider, near, ticket };
  }

  @Post("api/demo/orders/:id/pay")
  async pay(
    @Param("id", ParseUUIDPipe) id: string,
    @Headers("authorization") auth: string,
  ) {
    if (process.env.EVAL_ENABLED !== "true") throw new NotFoundException();
    let ticket;
    try {
      ticket = this.jwt.verify(auth?.replace(/^Bearer /, ""), {
        algorithms: ["HS256"],
      });
    } catch {
      throw new UnauthorizedException();
    }
    const order = await this.db.orderById(id);
    if (
      !order ||
      ticket.purpose !== "demo-payment" ||
      ticket.customer !== order.customer_id ||
      ticket.restaurant !== order.restaurant_id
    )
      throw new UnauthorizedException();
    if (order.paid_at) return { received: true };
    const body = JSON.stringify({
      id: "demo-" + id,
      type: "payment.succeeded",
      data: { order_id: id, amount: order.total },
    });
    const t = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", process.env.WEBHOOK_SECRET!)
      .update(t + "." + body)
      .digest("hex");
    const result = await fetch(
      "http://127.0.0.1:" +
        Number(process.env.PORT || 3000) +
        "/api/payments/webhook",
      {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          "X-Signature": "t=" + t + ",v1=" + signature,
        },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      },
    );
    await result.body?.cancel();
    if (!result.ok)
      throw new HttpException("Demo payment failed", result.status);
    return { received: true };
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
    Storefront,
    Orders,
    Payments,
    Riders,
    Routes,
    DispatchReceipt,
    TrackingController,
    SupportController,
    DispatchExplainer,
  ],
  providers: [
    Setup,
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
  // Dynamic JSON is read fresh. Static assets keep express.static's own ETags.
  app.getHttpAdapter().getInstance().disable("etag");
  app.use("/store", serveStatic(resolve("public")));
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
        .setDescription(
          "Start with **POST /api/eval/actors**. Paste one token in **Authorize** and switch roles as the order progresses. " +
            "Try the [concurrency test](/store/lab.html#race) or [shared delivery](/store/lab.html#shared) to exercise the live API with simulated payments.",
        )
        .setVersion("1")
        .addBearerAuth()
        .addGlobalResponse({
          status: "default",
          description:
            "Request failed. The error code and message explain why.",
          type: ErrorEnvelope,
        })
        .build(),
    ),
  );
  await app.listen(Number(process.env.PORT || 3000), "0.0.0.0");
}
start();
