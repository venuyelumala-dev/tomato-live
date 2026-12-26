-- Nullable additions keep existing orders and pre-upgrade offers readable.
ALTER TABLE "Order" ADD COLUMN route_id text, ADD COLUMN route_stop integer,
  ADD CONSTRAINT route_pair_fields CHECK (
    (route_id IS NULL AND route_stop IS NULL) OR
    (route_id IS NOT NULL AND route_stop IS NOT NULL AND route_stop IN (1,2)
     AND rider_id IS NOT NULL AND status IN ('PICKED_UP','DELIVERED'))
  );
CREATE UNIQUE INDEX "Order_route_id_route_stop_key" ON "Order"(route_id,route_stop);
ALTER TABLE "Offer" ADD COLUMN open_orders integer,
  ADD COLUMN nearby_count integer, ADD COLUMN rider_rank integer,
  ADD COLUMN ready_at timestamp(3), ADD COLUMN accepted_at timestamptz(3);
