CREATE TABLE IF NOT EXISTS "card_pickup_requests" (
    "id" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "pickupStationId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
    "issuerRequestId" TEXT,
    "issuerRequestNo" TEXT,
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "card_pickup_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "card_pickup_requests_transactionId_key" ON "card_pickup_requests"("transactionId");
CREATE INDEX IF NOT EXISTS "card_pickup_requests_status_idx" ON "card_pickup_requests"("status");
CREATE INDEX IF NOT EXISTS "card_pickup_requests_pickupStationId_idx" ON "card_pickup_requests"("pickupStationId");
CREATE INDEX IF NOT EXISTS "card_pickup_requests_userId_idx" ON "card_pickup_requests"("userId");

DO $$ BEGIN
  ALTER TABLE "card_pickup_requests" ADD CONSTRAINT "card_pickup_requests_transactionId_fkey"
    FOREIGN KEY ("transactionId") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "card_pickup_requests" ADD CONSTRAINT "card_pickup_requests_pickupStationId_fkey"
    FOREIGN KEY ("pickupStationId") REFERENCES "pickup_stations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
