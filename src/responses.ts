// OpenAPI models for public JSON. Persistence-only fields stay out of Swagger.
import { ApiProperty as Field } from "@nestjs/swagger";
import { Status } from "@prisma/client";
import { Point } from "./dto";

class ErrorDetail {
  @Field({ example: "CONFLICT" }) code!: string;
  @Field({ example: "Payment required" }) message!: string;
}

export class ErrorEnvelope {
  @Field() error!: ErrorDetail;
}

class SessionActor {
  @Field({ format: "uuid" }) id!: string;
  @Field({ description: "Bearer JWT valid for 24 hours" }) token!: string;
}
class SessionRider extends SessionActor {
  @Field({ type: "integer", example: 2 }) capacity!: number;
}

export class ActorSessions {
  @Field({ type: [SessionRider] }) riders!: SessionRider[];
  @Field({ type: [SessionActor] }) restaurants!: SessionActor[];
  @Field({ type: [SessionActor] }) customers!: SessionActor[];
}

export class OrderResponse {
  @Field({ format: "uuid" }) id!: string;
  @Field({ enum: Status }) status!: Status;
  @Field({ type: "integer", example: 500, description: "Minor currency units" })
  total!: number;
  @Field({ format: "uuid" }) customer_id!: string;
  @Field({ format: "uuid" }) restaurant_id!: string;
  @Field({ type: String, format: "uuid", nullable: true }) rider_id!:
    string | null;
  @Field() delivery!: Point;
  @Field({ type: "integer", nullable: true, minimum: 1, maximum: 2 })
  route_stop!: number | null;
  @Field({ type: String, format: "date-time", nullable: true }) paid_at!:
    string | null;
  @Field({ format: "date-time" }) created_at!: string;
  @Field({ format: "date-time" }) updated_at!: string;
}

export class SupportAnswer {
  @Field() answer!: string;
  @Field({ enum: Status }) order_status!: Status;
  @Field({ type: "integer", nullable: true, minimum: 0 }) eta_seconds!:
    number | null;
  @Field({
    enum: [
      "RIDER_UNAVAILABLE",
      "RIDER_OFFLINE",
      "DELIVERY_DELAY",
      "ON_TIME",
      "UNKNOWN",
    ],
  })
  delay_reason!: string;
  @Field({ enum: ["gemini_tools", "verified_fallback"] })
  answer_source!: string;
  @Field({ enum: ["verified_text", "tool_result", "deterministic"] })
  answer_mode!: string;
  @Field({ type: String, nullable: true }) provider_model!: string | null;
  @Field({ type: [String] }) provider_tools!: string[];
}
