import {
  IsUUID,
  IsInt,
  Min,
  Max,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsObject,
  IsDefined,
  ValidateNested,
  IsEnum,
  IsIn,
  IsString,
  Length,
} from "class-validator";
import { Type } from "class-transformer";
import { ApiProperty as Field } from "@nestjs/swagger";
import { Status } from "@prisma/client";

export class Point {
  @Field({ minimum: -90, maximum: 90, example: 17.38 })
  @IsNumber()
  @IsLatitude()
  lat!: number;
  @Field({ minimum: -180, maximum: 180, example: 78.48 })
  @IsNumber()
  @IsLongitude()
  lng!: number;
}
// Redis GEO uses the Web Mercator latitude range.
export class GeoPoint extends Point {
  @Field({ minimum: -85.05112878, maximum: 85.05112878, example: 17.38 })
  @Min(-85.05112878)
  @Max(85.05112878)
  declare lat: number;
}
export class Actors {
  @Field({ type: "integer", minimum: 0, maximum: 1000, example: 1 })
  @IsInt()
  @Min(0)
  @Max(1000)
  riders!: number;
  @Field({ type: "integer", minimum: 0, maximum: 1000, example: 1 })
  @IsInt()
  @Min(0)
  @Max(1000)
  restaurants!: number;
  @Field({ type: "integer", minimum: 0, maximum: 1000, example: 1 })
  @IsInt()
  @Min(0)
  @Max(1000)
  customers!: number;
  @Field()
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => GeoPoint)
  near!: GeoPoint;
  @Field({ type: "integer", minimum: 1, maximum: 20, example: 2 })
  @IsInt()
  @Min(1)
  @Max(20)
  rider_capacity!: number;
}
export class CreateOrder {
  @Field({ format: "uuid" }) @IsUUID() restaurant_id!: string;
  @Field({
    type: "integer",
    minimum: 1,
    maximum: 2147483647,
    example: 500,
    description: "Minor currency units",
  })
  @IsInt()
  @Min(1)
  @Max(2147483647)
  total!: number;
  @Field()
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => Point)
  delivery!: Point;
}
export class Change {
  @Field({ enum: Status, example: "ACCEPTED" }) @IsEnum(Status) status!: Status;
}
class Data {
  @Field({ format: "uuid" }) @IsUUID() order_id!: string;
  @Field({ type: "integer", minimum: 1, maximum: 2147483647, example: 500 })
  @IsInt()
  @Min(1)
  @Max(2147483647)
  amount!: number;
}
export class Webhook {
  @Field() @IsString() @Length(1, 200) id!: string;
  @Field({ example: "payment.succeeded" })
  @IsIn(["payment.succeeded"])
  type!: string;
  @Field()
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => Data)
  data!: Data;
}
