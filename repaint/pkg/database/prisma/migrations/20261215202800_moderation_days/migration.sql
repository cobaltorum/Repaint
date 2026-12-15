-- CreateEnum
CREATE TYPE "ModerationSource" AS ENUM ('Moderator', 'Automatic', 'Native');

-- CreateTable
CREATE TABLE "ModerationDay" (
    "guild_id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "moderator_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "source" "ModerationSource" NOT NULL,
    "count" INTEGER NOT NULL,

    CONSTRAINT "ModerationDay_pkey" PRIMARY KEY ("guild_id","day","moderator_id","action","source")
);

-- Counts what's still on record, so the totals don't start empty. Records deleted before now were
-- never counted, except that the audit log still knows of recent deletions.
INSERT INTO "ModerationDay" ("guild_id", "day", "moderator_id", "action", "source", "count")
SELECT "guild_id", to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), "moderator_id", "action", "source", sum("count")
FROM (
    SELECT
        "guild_id",
        "created_at" AS "at",
        CASE WHEN "flag" = 'Automatic' THEN '' ELSE "executor_id" END AS "moderator_id",
        lower("action"::text) AS "action",
        (CASE "flag" WHEN 'Automatic' THEN 'Automatic' WHEN 'Native' THEN 'Native' ELSE 'Moderator' END)::"ModerationSource" AS "source",
        1 AS "count"
    FROM "Infraction"

    UNION ALL

    SELECT
        "guild_id",
        "resolved_at",
        CASE WHEN "status" IN ('AutoResolved', 'AutoDisregarded') OR "auto_reason" IS NOT NULL THEN '' ELSE "resolved_by" END,
        CASE WHEN "status" IN ('Resolved', 'AutoResolved') THEN 'report_resolved' ELSE 'report_disregarded' END,
        (CASE WHEN "status" IN ('AutoResolved', 'AutoDisregarded') OR "auto_reason" IS NOT NULL THEN 'Automatic' ELSE 'Moderator' END)::"ModerationSource",
        1
    FROM "MessageReport"
    WHERE "status" <> 'Pending' AND "resolved_at" IS NOT NULL AND "resolved_by" IS NOT NULL

    UNION ALL

    SELECT
        "guild_id",
        "resolved_at",
        "resolved_by",
        'ban_request_' || lower("status"::text),
        'Moderator',
        1
    FROM "BanRequest"
    WHERE "status" IN ('Accepted', 'Denied', 'Disregarded') AND "resolved_at" IS NOT NULL AND "resolved_by" IS NOT NULL

    UNION ALL

    SELECT
        "guild_id",
        "at",
        CASE WHEN "actor_type" = 'Moderator' THEN coalesce("actor_id", '') ELSE '' END,
        'infraction_deleted',
        (CASE WHEN "actor_type" = 'Moderator' THEN 'Moderator' ELSE 'Automatic' END)::"ModerationSource",
        CASE WHEN "action" = 'infractions_cleared' THEN coalesce("count", 1) ELSE 1 END
    FROM "AuditEntry"
    WHERE "action" IN ('infraction_deleted', 'infractions_cleared', 'punishment_undone')
) AS "done"
GROUP BY 1, 2, 3, 4, 5;
