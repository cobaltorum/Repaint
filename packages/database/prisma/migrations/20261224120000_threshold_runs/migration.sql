-- CreateTable
CREATE TABLE "ThresholdRun" (
    "id" SERIAL NOT NULL,
    "guild_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "threshold_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ThresholdRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ThresholdRun_guild_id_target_id_threshold_id_created_at_idx" ON "ThresholdRun"("guild_id", "target_id", "threshold_id", "created_at" DESC);


-- Thresholds recorded the runs that punished on the punishment itself. Keep them, so a threshold
-- that doesn't repeat still waits out its window for members it already reached.
INSERT INTO "ThresholdRun" ("guild_id", "target_id", "threshold_id", "created_at")
SELECT "guild_id", "target_id", "threshold_key", "created_at"
FROM "Infraction"
WHERE "threshold_key" IS NOT NULL;
