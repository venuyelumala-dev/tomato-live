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
  @Field() @IsNumber() @IsLatitude() lat!: number;
  @Field() @IsNumber() @IsLongitude() lng!: number;
}
// Redis GEO uses the Web Mercator latitude range.
export class GeoPoint extends Point {
  @Field({ minimum: -85.05112878, maximum: 85.05112878 })
  @Min(-85.05112878)
  @Max(85.05112878)
  declare lat: number;
}
export class Actors {
  @Field() @IsInt() @Min(0) @Max(1000) riders!: number;
  @Field() @IsInt() @Min(0) @Max(1000) restaurants!: number;
  @Field() @IsInt() @Min(0) @Max(1000) customers!: number;
  @Field()
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => GeoPoint)
  near!: GeoPoint;
  @Field() @IsInt() @Min(1) @Max(20) rider_capacity!: number;
}
export class CreateOrder {
  @Field() @IsUUID() restaurant_id!: string;
  @Field({ description: "Minor currency units" })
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
  @Field({ enum: Status }) @IsEnum(Status) status!: Status;
}
class Data {
  @Field() @IsUUID() order_id!: string;
  @Field() @IsInt() @Min(1) @Max(2147483647) amount!: number;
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
