-- CreateTable
CREATE TABLE "ServerMigration" (
    "guild_id" TEXT NOT NULL,
    "permissions" JSONB NOT NULL,
    "locked" BOOLEAN NOT NULL,
    "imported_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "synced_by" TEXT,
    "synced_at" TIMESTAMPTZ(3),

    CONSTRAINT "ServerMigration_pkey" PRIMARY KEY ("guild_id")
);

