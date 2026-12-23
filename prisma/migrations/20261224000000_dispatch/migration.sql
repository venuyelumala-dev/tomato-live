-- CreateEnum
CREATE TYPE "OfferState" AS ENUM ('PENDING', 'ACCEPTED', 'EXPIRED');

-- AlterTable
ALTER TABLE "Actor" ADD COLUMN     "used" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "DispatchJob" ADD COLUMN     "due" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "Offer" (
    "offer_id" TEXT NOT NULL,
    "rider_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "state" "OfferState" NOT NULL DEFAULT 'PENDING',
    "expires_at" TIMESTAMPTZ(3) NOT NULL DEFAULT (clock_timestamp() + interval '30 seconds'),

    CONSTRAINT "Offer_pkey" PRIMARY KEY ("offer_id")
);

-- CreateIndex
CREATE INDEX "Offer_rider_id_state_idx" ON "Offer"("rider_id", "state");

-- CreateIndex
CREATE INDEX "Offer_order_id_idx" ON "Offer"("order_id");

-- CreateIndex
CREATE INDEX "DispatchJob_due_idx" ON "DispatchJob"("due");

-- AddForeignKey
ALTER TABLE "Offer" ADD CONSTRAINT "Offer_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "Actor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Offer" ADD CONSTRAINT "Offer_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A slot is held from the first offer until expiry or completed delivery.
ALTER TABLE "Actor" ADD CONSTRAINT "rider_slots_in_range" CHECK (
    CASE WHEN role = 'RIDER'
      THEN capacity IS NOT NULL AND capacity > 0 AND used BETWEEN 0 AND capacity
      ELSE used = 0
    END
);

-- An expired offer is history. All other offers for the order are exclusive.
CREATE UNIQUE INDEX "Offer_one_live_per_order" ON "Offer" (order_id)
    WHERE state IN ('PENDING', 'ACCEPTED');
