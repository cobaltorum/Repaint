-- CreateEnum
CREATE TYPE "LimitOverrideSource" AS ENUM ('Developer');

-- CreateTable
CREATE TABLE "LimitOverride" (
    "id" SERIAL NOT NULL,
    "guild_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,
    "source" "LimitOverrideSource" NOT NULL,
    "created_by" TEXT NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "LimitOverride_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LimitOverride_guild_id_idx" ON "LimitOverride"("guild_id");

