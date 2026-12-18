#!/bin/sh

# Docker entrypoint script for Sochatoa API

set -e

echo "=========================================="
echo "Sochatoa API - Starting..."
echo "=========================================="

# ──────────────────────────────────────────────
# 1. Wait for PostgreSQL
# ──────────────────────────────────────────────
DB_HOST=$(echo "$DATABASE_URL" | sed -n 's/.*@\([^:\/]*\).*/\1/p')
DB_PORT=$(echo "$DATABASE_URL" | sed -n 's/.*:\([0-9]*\)\/.*/\1/p')
[ -z "$DB_PORT" ] && DB_PORT=5432

echo "⏳ Waiting for PostgreSQL at $DB_HOST:$DB_PORT..."
max_attempts=30
attempt=0
while [ $attempt -lt $max_attempts ]; do
  if nc -z "$DB_HOST" "$DB_PORT" 2>/dev/null; then
    echo "✅ PostgreSQL is ready!"
    break
  fi
  attempt=$((attempt + 1))
  echo "   attempt $attempt/$max_attempts"
  sleep 2
done
if [ $attempt -eq $max_attempts ]; then
  echo "❌ PostgreSQL did not become ready in time"
  exit 1
fi

# ──────────────────────────────────────────────
# 2. Wait for Redis
# ──────────────────────────────────────────────
REDIS_HOST=$(echo "$REDIS_URL" | sed -n 's/redis:\/\/\([^:]*\).*/\1/p')
REDIS_PORT=$(echo "$REDIS_URL" | sed -n 's/.*:\([0-9]*\)$/\1/p')
[ -z "$REDIS_PORT" ] || [ "$REDIS_PORT" = "$REDIS_HOST" ] && REDIS_PORT=6379
[ -z "$REDIS_HOST" ] && REDIS_HOST=$(echo "$REDIS_URL" | sed -n 's/redis:\/\/\(.*\)/\1/p' | cut -d: -f1)

echo "⏳ Waiting for Redis at $REDIS_HOST:$REDIS_PORT..."
attempt=0
while [ $attempt -lt $max_attempts ]; do
  if nc -z "$REDIS_HOST" "$REDIS_PORT" 2>/dev/null; then
    echo "✅ Redis is ready!"
    break
  fi
  attempt=$((attempt + 1))
  echo "   attempt $attempt/$max_attempts"
  sleep 2
done
if [ $attempt -eq $max_attempts ]; then
  echo "⚠️  Redis did not become ready in time (continuing anyway...)"
fi

# ──────────────────────────────────────────────
# 2b. Ensure the database session timezone is UTC
#     (Postgres previously defaulted to Africa/Lagos, which made
#      TIMESTAMP-without-timezone columns — e.g. createdAt — store
#      wall-clock WAT instead of UTC, showing up as "1 hour behind"
#      wherever the app displays those timestamps.)
# ──────────────────────────────────────────────
DB_NAME=$(echo "$DATABASE_URL" | sed -n 's#.*/\([^/?]*\)\(\?.*\)\{0,1\}$#\1#p')
if [ -n "$DB_NAME" ]; then
  echo "🕐 Ensuring database timezone is UTC for \"$DB_NAME\"..."
  psql "${DATABASE_URL%\?*}" -c "ALTER DATABASE \"$DB_NAME\" SET timezone TO 'UTC';" \
    && echo "✅ Database timezone set to UTC" \
    || echo "⚠️  Could not set database timezone — continuing"
fi

# ──────────────────────────────────────────────
# 3. Run Prisma migrations
# ──────────────────────────────────────────────
echo ""
echo "🚀 Running database migrations and schema sync..."
npx prisma migrate deploy && echo "✅ Migrations deployed successfully" || echo "⚠️  Migration deploy had issues — continuing"
npx prisma db push --accept-data-loss && echo "✅ Schema synced via db push successfully" || echo "⚠️  Prisma db push had issues — continuing"

# ──────────────────────────────────────────────
# 4. Schema fallback (idempotent safety net)
#    Covers any schema changes not yet in a migration.
#    All statements use IF NOT EXISTS / IF EXISTS guards.
# ──────────────────────────────────────────────
echo ""
echo "🔧 Applying schema fallback patches..."
cat > /tmp/schema-fallback.sql <<'EOF'
-- Ensure taxClearanceNumber column exists
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "taxClearanceNumber" TEXT;

-- Ensure agents.password column exists
ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "password" TEXT;

-- Ensure agents.isActive defaults to false
ALTER TABLE "agents" ALTER COLUMN "isActive" SET DEFAULT false;

-- Ensure agents.isApproved defaults to false
ALTER TABLE "agents" ALTER COLUMN "isApproved" SET DEFAULT false;

-- Ensure departments.isDefault exists
ALTER TABLE "departments" ADD COLUMN IF NOT EXISTS "isDefault" BOOLEAN NOT NULL DEFAULT false;

-- Ensure AGENT_SET_PASSWORD exists in OtpPurpose enum
DO $$ BEGIN
  ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'AGENT_SET_PASSWORD';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Ensure CHANGE_PASSWORD exists in OtpPurpose enum
DO $$ BEGIN
  ALTER TYPE "OtpPurpose" ADD VALUE IF NOT EXISTS 'CHANGE_PASSWORD';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Ensure users.createdByAgentId column exists
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "createdByAgentId" TEXT;
CREATE INDEX IF NOT EXISTS "users_createdByAgentId_idx" ON "users"("createdByAgentId");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_createdByAgentId_fkey') THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "users_createdByAgentId_fkey"
      FOREIGN KEY ("createdByAgentId") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Ensure transactions.createdByAgentId column exists
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "createdByAgentId" TEXT;
CREATE INDEX IF NOT EXISTS "transactions_createdByAgentId_idx" ON "transactions"("createdByAgentId");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transactions_createdByAgentId_fkey') THEN
    ALTER TABLE "transactions"
      ADD CONSTRAINT "transactions_createdByAgentId_fkey"
      FOREIGN KEY ("createdByAgentId") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transactions_userId_fkey') THEN
    ALTER TABLE "transactions"
      ADD CONSTRAINT "transactions_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "tickets" ADD COLUMN IF NOT EXISTS "createdByAgentId" TEXT;
CREATE INDEX IF NOT EXISTS "tickets_createdByAgentId_idx" ON "tickets"("createdByAgentId");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_createdByAgentId_fkey') THEN
    ALTER TABLE "tickets"
      ADD CONSTRAINT "tickets_createdByAgentId_fkey"
      FOREIGN KEY ("createdByAgentId") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "tickets" ADD COLUMN IF NOT EXISTS "createdByAdminId" TEXT;
CREATE INDEX IF NOT EXISTS "tickets_createdByAdminId_idx" ON "tickets"("createdByAdminId");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_createdByAdminId_fkey') THEN
    ALTER TABLE "tickets"
      ADD CONSTRAINT "tickets_createdByAdminId_fkey"
      FOREIGN KEY ("createdByAdminId") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "tickets" ADD COLUMN IF NOT EXISTS "transactionId" TEXT;
CREATE INDEX IF NOT EXISTS "tickets_transactionId_idx" ON "tickets"("transactionId");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_transactionId_fkey') THEN
    ALTER TABLE "tickets"
      ADD CONSTRAINT "tickets_transactionId_fkey"
      FOREIGN KEY ("transactionId") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "exchange_rates" ADD COLUMN IF NOT EXISTS "note" TEXT;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'admin_users' AND column_name = 'sequenceId') THEN
    ALTER TABLE "admin_users" ADD COLUMN "sequenceId" SERIAL;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admin_users_sequenceId_key') THEN
      ALTER TABLE "admin_users" ADD CONSTRAINT "admin_users_sequenceId_key" UNIQUE ("sequenceId");
    END IF;
  END IF;
END $$;

-- Ensure EscrowAccountStatus enum and escrow_accounts table exist
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'EscrowAccountStatus') THEN
    CREATE TYPE "EscrowAccountStatus" AS ENUM ('ACTIVE', 'INACTIVE');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "escrow_accounts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "currency" TEXT NOT NULL DEFAULT 'NGN - Naira',
  "bankName" TEXT NOT NULL,
  "accountNumber" TEXT NOT NULL,
  "accountName" TEXT NOT NULL,
  "status" "EscrowAccountStatus" NOT NULL DEFAULT 'ACTIVE',
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "escrow_accounts_accountNumber_key" ON "escrow_accounts"("accountNumber");
CREATE INDEX IF NOT EXISTS "escrow_accounts_status_idx" ON "escrow_accounts"("status");

-- Ensure pickup_stations table exists
CREATE TABLE IF NOT EXISTS "pickup_stations" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phoneNumber" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "region" TEXT NOT NULL,
  "address" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "pickup_stations_name_idx" ON "pickup_stations"("name");
CREATE INDEX IF NOT EXISTS "pickup_stations_state_idx" ON "pickup_stations"("state");
CREATE INDEX IF NOT EXISTS "pickup_stations_region_idx" ON "pickup_stations"("region");
CREATE INDEX IF NOT EXISTS "pickup_stations_status_idx" ON "pickup_stations"("status");

-- Seed a default USD->NGN exchange rate if none exist
DO $$
DECLARE rate_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO rate_count FROM "exchange_rates";
  IF rate_count = 0 THEN
    INSERT INTO "exchange_rates"(
      "id","fromCurrency","toCurrency","rate","buyRate","sellRate","source","validFrom","validUntil","createdAt","updatedAt","isActive"
    ) VALUES (
      gen_random_uuid(), 'USD', 'NGN', 1500.000000, 1490.000000, 1500.000000, 'SEED',
      NOW() - INTERVAL '1 hour', NOW() + INTERVAL '30 days', NOW(), NOW(), true
    );
  END IF;
END $$;

-- Ensure TransactionMode enum and column exist
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'TransactionMode') THEN
    CREATE TYPE "TransactionMode" AS ENUM ('BUY', 'SELL');
  END IF;
END $$;
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "transaction_mode" "TransactionMode";
CREATE INDEX IF NOT EXISTS "transactions_transaction_mode_idx" ON "transactions"("transaction_mode");

-- Convert admin_actions.actionType from enum to TEXT if needed
DO $$
DECLARE col_data_type TEXT; col_udt_name TEXT;
BEGIN
  SELECT data_type, udt_name INTO col_data_type, col_udt_name
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'admin_actions' AND column_name = 'actionType';

  IF col_data_type = 'USER-DEFINED' AND col_udt_name = 'ActionType' THEN
    IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'admin_actions_actionType_idx') THEN
      EXECUTE 'DROP INDEX "admin_actions_actionType_idx"';
    END IF;
    ALTER TABLE "admin_actions" ADD COLUMN IF NOT EXISTS "actionType_text" TEXT;
    UPDATE "admin_actions" SET "actionType_text" = "actionType"::text WHERE "actionType" IS NOT NULL;
    ALTER TABLE "admin_actions" DROP COLUMN "actionType";
    ALTER TABLE "admin_actions" RENAME COLUMN "actionType_text" TO "actionType";
    CREATE INDEX IF NOT EXISTS "admin_actions_actionType_idx" ON "admin_actions"("actionType");
  END IF;
END $$;

-- Ensure cash_pickup recipient fields are nullable
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'cash_pickup' AND column_name = 'recipientName' AND is_nullable = 'NO') THEN
    ALTER TABLE "cash_pickup" ALTER COLUMN "recipientName" DROP NOT NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'cash_pickup' AND column_name = 'recipientPhone' AND is_nullable = 'NO') THEN
    ALTER TABLE "cash_pickup" ALTER COLUMN "recipientPhone" DROP NOT NULL;
  END IF;
END $$;

-- Ensure createdBy/createdById columns exist in roles and departments
ALTER TABLE "roles" ADD COLUMN IF NOT EXISTS "createdBy" TEXT;
ALTER TABLE "roles" ADD COLUMN IF NOT EXISTS "createdById" TEXT;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'roles_createdById_fkey') THEN
    ALTER TABLE "roles" ADD CONSTRAINT "roles_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "roles_createdById_idx" ON "roles"("createdById");

ALTER TABLE "departments" ADD COLUMN IF NOT EXISTS "createdBy" TEXT;
ALTER TABLE "departments" ADD COLUMN IF NOT EXISTS "createdById" TEXT;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'departments_createdById_fkey') THEN
    ALTER TABLE "departments" ADD CONSTRAINT "departments_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "departments_createdById_idx" ON "departments"("createdById");

-- Ensure new DocumentType enum values exist
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'TCC'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'STATEMENT_OF_RESULT'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'DEGREE'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'MEMBERSHIP_CARD'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'WORK_PERMIT'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'PROOF_OF_FUNDS'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'SOURCE_OF_FUNDS_DECLARATION'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'DIGITAL_SIGNATURE'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'BANK_VERIFICATION'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'STUDENT_PASSPORT'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TYPE "TransactionStatus" ADD VALUE IF NOT EXISTS 'PENDING_RECORD_VALIDATION'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "TransactionStatus" ADD VALUE IF NOT EXISTS 'AWAITING_DISBURSEMENT'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "TransactionStatus" ADD VALUE IF NOT EXISTS 'AWAITING_REFUND_VERIFICATION'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "TransactionStatus" ADD VALUE IF NOT EXISTS 'REFUNDED'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "TransactionStep" ADD VALUE IF NOT EXISTS 'REFUNDED'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "TransactionStep" ADD VALUE IF NOT EXISTS 'COMPLETED'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "VerificationStatus" ADD VALUE IF NOT EXISTS 'REJECTED'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "DisbursementOption" ADD VALUE IF NOT EXISTS 'CASH_AND_TRANSFER'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE "ProvidusTransactionStatus" ADD VALUE IF NOT EXISTS 'REVERSED'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN ALTER TABLE "user_kyc" ADD COLUMN IF NOT EXISTS "passportIssueDate" TIMESTAMPTZ; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "user_kyc" ADD COLUMN IF NOT EXISTS "passportExpiryDate" TIMESTAMPTZ; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "customer_bank_accounts" ADD COLUMN IF NOT EXISTS "currency" TEXT; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "customer_bank_accounts" ADD COLUMN IF NOT EXISTS "swiftCode" TEXT; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "customer_bank_accounts" ADD COLUMN IF NOT EXISTS "iban" TEXT; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "customer_bank_accounts" ADD COLUMN IF NOT EXISTS "routingNumber" TEXT; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "customer_bank_accounts" ADD COLUMN IF NOT EXISTS "bankAddress" TEXT; EXCEPTION WHEN others THEN NULL; END $$;

-- Providus / Settlement enums and tables
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SettlementDirection') THEN CREATE TYPE "SettlementDirection" AS ENUM ('INBOUND', 'OUTBOUND'); END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SettlementStatus') THEN CREATE TYPE "SettlementStatus" AS ENUM ('PENDING', 'PROCESSING', 'SUBMITTED', 'COMPLETED', 'FAILED', 'CANCELLED', 'REQUIRES_APPROVAL'); END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'VirtualAccountType') THEN CREATE TYPE "VirtualAccountType" AS ENUM ('DYNAMIC', 'RESERVED'); END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'VirtualAccountStatus') THEN CREATE TYPE "VirtualAccountStatus" AS ENUM ('ACTIVE', 'INACTIVE', 'BLACKLISTED'); END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ProvidusTransactionStatus') THEN CREATE TYPE "ProvidusTransactionStatus" AS ENUM ('PENDING', 'VERIFIED', 'SETTLED', 'FAILED'); END IF; END $$;

CREATE TABLE IF NOT EXISTS "virtual_accounts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT,
  "transactionId" TEXT UNIQUE,
  "accountNumber" TEXT NOT NULL UNIQUE,
  "accountName" TEXT NOT NULL,
  "type" "VirtualAccountType" NOT NULL,
  "status" "VirtualAccountStatus" NOT NULL DEFAULT 'ACTIVE',
  "bankName" TEXT NOT NULL DEFAULT 'Providus Bank',
  "initiationTranRef" TEXT,
  "bvn" TEXT,
  "isBlacklisted" BOOLEAN NOT NULL DEFAULT false,
  "blacklistedAt" TIMESTAMP(3),
  "blacklistReason" TEXT,
  "expiresAt" TIMESTAMP(3),
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "virtual_accounts_userId_idx" ON "virtual_accounts"("userId");
CREATE INDEX IF NOT EXISTS "virtual_accounts_transactionId_idx" ON "virtual_accounts"("transactionId");
CREATE INDEX IF NOT EXISTS "virtual_accounts_accountNumber_idx" ON "virtual_accounts"("accountNumber");
CREATE INDEX IF NOT EXISTS "virtual_accounts_status_idx" ON "virtual_accounts"("status");

CREATE TABLE IF NOT EXISTS "providus_deposits" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "virtualAccountId" TEXT NOT NULL,
  "transactionId" TEXT,
  "sessionId" TEXT NOT NULL UNIQUE,
  "settlementId" TEXT UNIQUE,
  "accountNumber" TEXT NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "settledAmount" DECIMAL(18,2) NOT NULL,
  "feeAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "vatAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "sourceAccountNumber" TEXT,
  "sourceAccountName" TEXT,
  "sourceBankName" TEXT,
  "channelId" TEXT,
  "tranRemarks" TEXT,
  "tranDateTime" TIMESTAMP(3),
  "status" "ProvidusTransactionStatus" NOT NULL DEFAULT 'PENDING',
  "verifiedAt" TIMESTAMP(3),
  "webhookReceivedAt" TIMESTAMP(3),
  "webhookPayload" JSONB,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "providus_deposits_virtualAccountId_fkey" FOREIGN KEY ("virtualAccountId") REFERENCES "virtual_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "providus_deposits_virtualAccountId_idx" ON "providus_deposits"("virtualAccountId");
CREATE INDEX IF NOT EXISTS "providus_deposits_transactionId_idx" ON "providus_deposits"("transactionId");
CREATE INDEX IF NOT EXISTS "providus_deposits_sessionId_idx" ON "providus_deposits"("sessionId");
CREATE INDEX IF NOT EXISTS "providus_deposits_settlementId_idx" ON "providus_deposits"("settlementId");
CREATE INDEX IF NOT EXISTS "providus_deposits_status_idx" ON "providus_deposits"("status");
CREATE INDEX IF NOT EXISTS "providus_deposits_accountNumber_idx" ON "providus_deposits"("accountNumber");

CREATE TABLE IF NOT EXISTS "settlement_batches" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "batchNumber" TEXT NOT NULL UNIQUE,
  "direction" "SettlementDirection" NOT NULL,
  "totalAmount" DECIMAL(18,2) NOT NULL,
  "totalCount" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "status" "SettlementStatus" NOT NULL DEFAULT 'PENDING',
  "description" TEXT,
  "createdBy" TEXT NOT NULL,
  "approvedBy" TEXT,
  "processedBy" TEXT,
  "approvedAt" TIMESTAMP(3),
  "submittedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "failureReason" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "settlement_batches_batchNumber_idx" ON "settlement_batches"("batchNumber");
CREATE INDEX IF NOT EXISTS "settlement_batches_status_idx" ON "settlement_batches"("status");
CREATE INDEX IF NOT EXISTS "settlement_batches_createdBy_idx" ON "settlement_batches"("createdBy");
CREATE INDEX IF NOT EXISTS "settlement_batches_direction_idx" ON "settlement_batches"("direction");

CREATE TABLE IF NOT EXISTS "outbound_settlements" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "batchId" TEXT,
  "transactionId" TEXT,
  "referenceNumber" TEXT NOT NULL UNIQUE,
  "amount" DECIMAL(18,2) NOT NULL,
  "currency" TEXT NOT NULL,
  "status" "SettlementStatus" NOT NULL DEFAULT 'PENDING',
  "beneficiaryName" TEXT NOT NULL,
  "beneficiaryBank" TEXT,
  "beneficiaryAccount" TEXT,
  "beneficiarySwift" TEXT,
  "beneficiaryIban" TEXT,
  "beneficiaryCountry" TEXT,
  "beneficiaryAddress" TEXT,
  "paymentMethod" TEXT NOT NULL,
  "paymentReference" TEXT,
  "paymentProof" TEXT,
  "providusReference" TEXT,
  "providusSessionId" TEXT,
  "providusResponse" JSONB,
  "initiatedBy" TEXT NOT NULL,
  "approvedBy" TEXT,
  "processedBy" TEXT,
  "initiatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "approvedAt" TIMESTAMP(3),
  "processedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "failedAt" TIMESTAMP(3),
  "failureReason" TEXT,
  "notes" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "outbound_settlements_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "settlement_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "outbound_settlements_batchId_idx" ON "outbound_settlements"("batchId");
CREATE INDEX IF NOT EXISTS "outbound_settlements_transactionId_idx" ON "outbound_settlements"("transactionId");
CREATE INDEX IF NOT EXISTS "outbound_settlements_referenceNumber_idx" ON "outbound_settlements"("referenceNumber");
CREATE INDEX IF NOT EXISTS "outbound_settlements_status_idx" ON "outbound_settlements"("status");
CREATE INDEX IF NOT EXISTS "outbound_settlements_initiatedBy_idx" ON "outbound_settlements"("initiatedBy");

CREATE TABLE IF NOT EXISTS "settlement_reconciliations" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "settlementId" TEXT NOT NULL,
  "reconciliationType" TEXT NOT NULL,
  "expectedAmount" DECIMAL(18,2) NOT NULL,
  "actualAmount" DECIMAL(18,2),
  "variance" DECIMAL(18,2),
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "providusData" JSONB,
  "reconciledBy" TEXT,
  "reconciledAt" TIMESTAMP(3),
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "settlement_reconciliations_settlementId_idx" ON "settlement_reconciliations"("settlementId");
CREATE INDEX IF NOT EXISTS "settlement_reconciliations_status_idx" ON "settlement_reconciliations"("status");

-- Workflow enums and schema updates
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'WorkflowProcessType') THEN CREATE TYPE "WorkflowProcessType" AS ENUM ('RIGID_LINEAR', 'FLEXIBLE'); END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ApprovalType') THEN CREATE TYPE "ApprovalType" AS ENUM ('TRANSACTION', 'REFUND', 'RATE'); END IF; END $$;

ALTER TABLE "workflow_templates" ADD COLUMN IF NOT EXISTS "description" TEXT;
ALTER TABLE "workflow_templates" ADD COLUMN IF NOT EXISTS "processType" "WorkflowProcessType" NOT NULL DEFAULT 'RIGID_LINEAR';
ALTER TABLE "workflow_templates" ADD COLUMN IF NOT EXISTS "action" TEXT;
ALTER TABLE "workflow_templates" ADD COLUMN IF NOT EXISTS "branchId" TEXT;
ALTER TABLE "workflow_templates" ADD COLUMN IF NOT EXISTS "type" TEXT;
ALTER TABLE "workflow_templates" ALTER COLUMN "type" TYPE TEXT;
ALTER TABLE "workflow_templates" ADD COLUMN IF NOT EXISTS "approvalType" "ApprovalType" NOT NULL DEFAULT 'TRANSACTION';
ALTER TABLE "workflow_templates" ADD COLUMN IF NOT EXISTS "minAmount" DECIMAL(18, 2);
ALTER TABLE "workflow_templates" ADD COLUMN IF NOT EXISTS "maxAmount" DECIMAL(18, 2);
CREATE INDEX IF NOT EXISTS "workflow_templates_branchId_idx" ON "workflow_templates"("branchId");

ALTER TABLE "workflow_stages" ADD COLUMN IF NOT EXISTS "type" TEXT;
ALTER TABLE "workflow_stages" ALTER COLUMN "type" TYPE TEXT;
ALTER TABLE "workflow_stages" ADD COLUMN IF NOT EXISTS "escalationAdminId" TEXT;
CREATE INDEX IF NOT EXISTS "workflow_stages_escalationAdminId_idx" ON "workflow_stages"("escalationAdminId");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_stages_escalationAdminId_fkey') THEN
    ALTER TABLE "workflow_stages" ADD CONSTRAINT "workflow_stages_escalationAdminId_fkey" FOREIGN KEY ("escalationAdminId") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "workflow_assignees" ADD COLUMN IF NOT EXISTS "order" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "workflowTemplateId" TEXT;
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "currentWorkflowStageId" TEXT;
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "disbursementWorkflowTemplateId" TEXT;
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "disbursementWorkflowStageId" TEXT;
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "disbursementApprovalStatus" TEXT;
CREATE INDEX IF NOT EXISTS "transactions_disbursementWorkflowTemplateId_idx" ON "transactions"("disbursementWorkflowTemplateId");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transactions_disbursementWorkflowTemplateId_fkey') THEN
    ALTER TABLE "transactions"
      ADD CONSTRAINT "transactions_disbursementWorkflowTemplateId_fkey"
      FOREIGN KEY ("disbursementWorkflowTemplateId") REFERENCES "workflow_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN ALTER TYPE "ApprovalType" ADD VALUE IF NOT EXISTS 'DISBURSEMENT'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "workflow_stage_types" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "workflow_stage_types_name_key" ON "workflow_stage_types"("name");

ALTER TABLE "exchange_rates" ADD COLUMN IF NOT EXISTS "workflowTemplateId" TEXT;
ALTER TABLE "exchange_rates" ADD COLUMN IF NOT EXISTS "currentWorkflowStageId" TEXT;
ALTER TABLE "exchange_rates" ADD COLUMN IF NOT EXISTS "isApproved" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS "exchange_rates_workflowTemplateId_idx" ON "exchange_rates"("workflowTemplateId");
CREATE INDEX IF NOT EXISTS "exchange_rates_currentWorkflowStageId_idx" ON "exchange_rates"("currentWorkflowStageId");

ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "workflowTemplateId" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "currentWorkflowStageId" TEXT;
CREATE INDEX IF NOT EXISTS "wallet_entries_workflowTemplateId_idx" ON "wallet_entries"("workflowTemplateId");
CREATE INDEX IF NOT EXISTS "wallet_entries_currentWorkflowStageId_idx" ON "wallet_entries"("currentWorkflowStageId");

ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "amountPaid" DECIMAL(18,2);
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "balanceDue" DECIMAL(18,2);

-- Customer bank accounts and wallet tables
CREATE TABLE IF NOT EXISTS "customer_bank_accounts" (
  "id"            TEXT NOT NULL PRIMARY KEY,
  "userId"        TEXT NOT NULL,
  "bankName"      TEXT NOT NULL,
  "accountNumber" TEXT NOT NULL,
  "accountName"   TEXT NOT NULL,
  "isVerified"    BOOLEAN NOT NULL DEFAULT false,
  "isDefault"     BOOLEAN NOT NULL DEFAULT false,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "customer_bank_accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "customer_bank_accounts_userId_accountNumber_key" UNIQUE ("userId", "accountNumber")
);
CREATE INDEX IF NOT EXISTS "customer_bank_accounts_userId_idx" ON "customer_bank_accounts"("userId");

CREATE TABLE IF NOT EXISTS "transaction_bank_accounts" (
  "id"                    TEXT NOT NULL PRIMARY KEY,
  "transactionId"         TEXT NOT NULL,
  "customerBankAccountId" TEXT NOT NULL,
  "createdAt"             TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "transaction_bank_accounts_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "transaction_bank_accounts_customerBankAccountId_fkey" FOREIGN KEY ("customerBankAccountId") REFERENCES "customer_bank_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "transaction_bank_accounts_transactionId_customerBankAccountId_key" UNIQUE ("transactionId", "customerBankAccountId")
);
CREATE INDEX IF NOT EXISTS "transaction_bank_accounts_transactionId_idx" ON "transaction_bank_accounts"("transactionId");

DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'DisbursementOption') THEN CREATE TYPE "DisbursementOption" AS ENUM ('ELECTRONIC_TRANSFER', 'CARD', 'CARD_AND_CASH', 'CASH_AND_TRANSFER'); END IF; END $$;
DO $$ BEGIN ALTER TYPE "DisbursementOption" ADD VALUE IF NOT EXISTS 'CASH_AND_TRANSFER'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "disbursementOption" "DisbursementOption";
CREATE INDEX IF NOT EXISTS "transactions_disbursementOption_idx" ON "transactions"("disbursementOption");

DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'WalletEntryType') THEN CREATE TYPE "WalletEntryType" AS ENUM ('DEBIT', 'CREDIT'); END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'WalletEntryStatus') THEN CREATE TYPE "WalletEntryStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED', 'REVERSED'); END IF; END $$;

CREATE TABLE IF NOT EXISTS "customer_wallets" (
  "id"        TEXT NOT NULL PRIMARY KEY,
  "userId"    TEXT NOT NULL UNIQUE,
  "balance"   DECIMAL(18,2) NOT NULL DEFAULT 0,
  "currency"  TEXT NOT NULL DEFAULT 'NGN',
  "isActive"  BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "customer_wallets_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "customer_wallets_userId_idx" ON "customer_wallets"("userId");

CREATE TABLE IF NOT EXISTS "wallet_entries" (
  "id"             TEXT NOT NULL PRIMARY KEY,
  "walletId"       TEXT NOT NULL,
  "transactionId"  TEXT,
  "transactionRef" TEXT,
  "sessionId"      TEXT,
  "type"           "WalletEntryType" NOT NULL,
  "amount"         DECIMAL(18,2) NOT NULL,
  "balanceBefore"  DECIMAL(18,2) NOT NULL,
  "balanceAfter"   DECIMAL(18,2) NOT NULL,
  "description"    TEXT,
  "status"         "WalletEntryStatus" NOT NULL DEFAULT 'COMPLETED',
  "metadata"       JSONB,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "wallet_entries_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "customer_wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "wallet_entries_walletId_idx"      ON "wallet_entries"("walletId");
CREATE INDEX IF NOT EXISTS "wallet_entries_transactionId_idx" ON "wallet_entries"("transactionId");
CREATE INDEX IF NOT EXISTS "wallet_entries_sessionId_idx"     ON "wallet_entries"("sessionId");
CREATE INDEX IF NOT EXISTS "wallet_entries_type_idx"          ON "wallet_entries"("type");
CREATE INDEX IF NOT EXISTS "wallet_entries_createdAt_idx"     ON "wallet_entries"("createdAt");

ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "matchStatus" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "linkedTransactionId" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "linkReason" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "isFlagged" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "flagReason" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "flaggedBy" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "flaggedAt" TIMESTAMP(3);
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "refundStatus" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "refundedBy" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "refundedAt" TIMESTAMP(3);
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "disbursementStatus" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "disbursedBy" TEXT;
ALTER TABLE "wallet_entries" ADD COLUMN IF NOT EXISTS "disbursedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "wallet_entries_matchStatus_idx" ON "wallet_entries"("matchStatus");
CREATE INDEX IF NOT EXISTS "wallet_entries_isFlagged_idx"   ON "wallet_entries"("isFlagged");

CREATE TABLE IF NOT EXISTS "wallet_entry_notes" (
  "id"        TEXT NOT NULL PRIMARY KEY,
  "entryId"   TEXT NOT NULL,
  "adminId"   TEXT NOT NULL,
  "note"      TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "wallet_entry_notes_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "wallet_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "wallet_entry_notes_entryId_idx" ON "wallet_entry_notes"("entryId");

-- Ensure branches.branchCode exists, backfilled for existing rows
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "branchCode" TEXT;
DO $$
DECLARE
  rec RECORD;
  seq INTEGER := 1;
BEGIN
  IF EXISTS (SELECT 1 FROM "branches" WHERE "branchCode" IS NULL) THEN
    FOR rec IN SELECT "id" FROM "branches" WHERE "branchCode" IS NULL ORDER BY "createdAt" ASC LOOP
      UPDATE "branches" SET "branchCode" = 'BR' || LPAD(seq::text, 2, '0') WHERE "id" = rec."id";
      seq := seq + 1;
    END LOOP;
  END IF;
END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'branches' AND column_name = 'branchCode' AND is_nullable = 'YES') THEN
    ALTER TABLE "branches" ALTER COLUMN "branchCode" SET NOT NULL;
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "branches_branchCode_key" ON "branches"("branchCode");

-- Ensure branches.city column exists
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "city" TEXT;

-- FX Inventory: cash disbursement (Admin -> Agent) and cash lodgment (Agent -> Admin)
DO $$ BEGIN
  ALTER TYPE "ApprovalType" ADD VALUE IF NOT EXISTS 'FX_CASH_DISBURSEMENT';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "FxInventoryEntryType" AS ENUM ('DEBIT', 'CREDIT');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "AgentCashEntryType" AS ENUM ('DEBIT', 'CREDIT');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "CashDisbursementStatus" AS ENUM ('PENDING_APPROVAL', 'APPROVED', 'REJECTED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "CashLodgmentStatus" AS ENUM ('PENDING_VERIFICATION', 'CONFIRMED', 'REJECTED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "fx_inventory_balances" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "branchId" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "balance" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "fx_inventory_balances_branchId_currency_key" ON "fx_inventory_balances"("branchId", "currency");

CREATE TABLE IF NOT EXISTS "fx_inventory_entries" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "balanceId" TEXT NOT NULL,
  "branchId" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "type" "FxInventoryEntryType" NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "balanceBefore" DECIMAL(18,2) NOT NULL,
  "balanceAfter" DECIMAL(18,2) NOT NULL,
  "sourceType" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "fx_inventory_entries_balanceId_idx" ON "fx_inventory_entries"("balanceId");
CREATE INDEX IF NOT EXISTS "fx_inventory_entries_sourceType_sourceId_idx" ON "fx_inventory_entries"("sourceType", "sourceId");

CREATE TABLE IF NOT EXISTS "agent_cash_balances" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "agentId" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "balance" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "agent_cash_balances_agentId_currency_key" ON "agent_cash_balances"("agentId", "currency");

CREATE TABLE IF NOT EXISTS "agent_cash_entries" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "agentBalanceId" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "type" "AgentCashEntryType" NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "balanceBefore" DECIMAL(18,2) NOT NULL,
  "balanceAfter" DECIMAL(18,2) NOT NULL,
  "sourceType" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "agent_cash_entries_agentBalanceId_idx" ON "agent_cash_entries"("agentBalanceId");
CREATE INDEX IF NOT EXISTS "agent_cash_entries_sourceType_sourceId_idx" ON "agent_cash_entries"("sourceType", "sourceId");

CREATE TABLE IF NOT EXISTS "cash_disbursements" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "referenceNumber" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "branchId" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "purpose" TEXT,
  "status" "CashDisbursementStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
  "initiatedBy" TEXT NOT NULL,
  "initiatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "workflowTemplateId" TEXT,
  "currentStageId" TEXT,
  "approvedBy" TEXT,
  "approvedAt" TIMESTAMP(3),
  "rejectedBy" TEXT,
  "rejectedAt" TIMESTAMP(3),
  "decisionReason" TEXT,
  "autoApproved" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "cash_disbursements_referenceNumber_key" ON "cash_disbursements"("referenceNumber");
CREATE INDEX IF NOT EXISTS "cash_disbursements_agentId_idx" ON "cash_disbursements"("agentId");
CREATE INDEX IF NOT EXISTS "cash_disbursements_branchId_currency_idx" ON "cash_disbursements"("branchId", "currency");
CREATE INDEX IF NOT EXISTS "cash_disbursements_status_idx" ON "cash_disbursements"("status");

CREATE TABLE IF NOT EXISTS "cash_disbursement_history" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "disbursementId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "performedBy" TEXT,
  "reason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "cash_disbursement_history_disbursementId_idx" ON "cash_disbursement_history"("disbursementId");

CREATE TABLE IF NOT EXISTS "cash_lodgments" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "referenceNumber" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "branchId" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "statedAmount" DECIMAL(18,2) NOT NULL,
  "confirmedAmount" DECIMAL(18,2),
  "varianceAmount" DECIMAL(18,2),
  "notes" TEXT,
  "status" "CashLodgmentStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "confirmedBy" TEXT,
  "confirmedAt" TIMESTAMP(3),
  "rejectedBy" TEXT,
  "rejectedAt" TIMESTAMP(3),
  "decisionReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "cash_lodgments_referenceNumber_key" ON "cash_lodgments"("referenceNumber");
CREATE INDEX IF NOT EXISTS "cash_lodgments_agentId_idx" ON "cash_lodgments"("agentId");
CREATE INDEX IF NOT EXISTS "cash_lodgments_branchId_currency_idx" ON "cash_lodgments"("branchId", "currency");
CREATE INDEX IF NOT EXISTS "cash_lodgments_status_idx" ON "cash_lodgments"("status");

-- Agent receipt confirmation step for cash disbursements
DO $$ BEGIN
  ALTER TYPE "CashDisbursementStatus" ADD VALUE IF NOT EXISTS 'COMPLETED';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE "cash_disbursements" ADD COLUMN IF NOT EXISTS "receiptConfirmedAt" TIMESTAMP(3);
ALTER TABLE "cash_disbursements" ADD COLUMN IF NOT EXISTS "receiptRejectedAt" TIMESTAMP(3);
ALTER TABLE "cash_disbursements" ADD COLUMN IF NOT EXISTS "receiptRejectionReason" TEXT;

DO $$ BEGIN
  ALTER TABLE "fx_inventory_balances" ADD CONSTRAINT "fx_inventory_balances_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "fx_inventory_entries" ADD CONSTRAINT "fx_inventory_entries_balanceId_fkey" FOREIGN KEY ("balanceId") REFERENCES "fx_inventory_balances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "agent_cash_balances" ADD CONSTRAINT "agent_cash_balances_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "agent_cash_entries" ADD CONSTRAINT "agent_cash_entries_agentBalanceId_fkey" FOREIGN KEY ("agentBalanceId") REFERENCES "agent_cash_balances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "cash_disbursements" ADD CONSTRAINT "cash_disbursements_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "cash_disbursement_history" ADD CONSTRAINT "cash_disbursement_history_disbursementId_fkey" FOREIGN KEY ("disbursementId") REFERENCES "cash_disbursements"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "cash_lodgments" ADD CONSTRAINT "cash_lodgments_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Agent physical cash counts (Inventory Position: Physical Count / Variance)
CREATE TABLE IF NOT EXISTS "agent_physical_counts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "agentId" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "countedAmount" DECIMAL(18,2) NOT NULL,
  "countDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "countedBy" TEXT NOT NULL,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "agent_physical_counts_agentId_currency_countDate_idx" ON "agent_physical_counts"("agentId", "currency", "countDate");
DO $$ BEGIN
  ALTER TABLE "agent_physical_counts" ADD CONSTRAINT "agent_physical_counts_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
-- Card pickup requests (admin approval of prepaid cards collected at a pickup station)
CREATE TABLE IF NOT EXISTS "card_pickup_requests" (
  "id" TEXT NOT NULL PRIMARY KEY,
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
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "card_pickup_requests_transactionId_key" ON "card_pickup_requests"("transactionId");
CREATE INDEX IF NOT EXISTS "card_pickup_requests_status_idx" ON "card_pickup_requests"("status");
CREATE INDEX IF NOT EXISTS "card_pickup_requests_pickupStationId_idx" ON "card_pickup_requests"("pickupStationId");
CREATE INDEX IF NOT EXISTS "card_pickup_requests_userId_idx" ON "card_pickup_requests"("userId");
DO $$ BEGIN
  ALTER TABLE "card_pickup_requests" ADD CONSTRAINT "card_pickup_requests_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "card_pickup_requests" ADD CONSTRAINT "card_pickup_requests_pickupStationId_fkey" FOREIGN KEY ("pickupStationId") REFERENCES "pickup_stations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

EOF

psql "${DATABASE_URL%\?*}" -f /tmp/schema-fallback.sql || echo "⚠️  Schema fallback had non-fatal errors, continuing..."
echo "✅ Schema fallback completed"

# ──────────────────────────────────────────────
# 5. Start the application
# ──────────────────────────────────────────────
echo ""
echo "🚀 Starting application..."
exec "$@"
