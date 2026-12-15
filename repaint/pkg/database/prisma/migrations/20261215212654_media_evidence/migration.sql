-- AlterEnum
ALTER TYPE "EvidenceKind" ADD VALUE 'Media';

-- AlterTable
ALTER TABLE "InfractionEvidence" ADD COLUMN     "attachment_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "message_id" TEXT;

-- CreateTable
CREATE TABLE "EvidenceMessage" (
    "guild_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "webhook_id" TEXT NOT NULL,
    "infraction_id" INTEGER NOT NULL,
    "attachment_ids" TEXT[],
    "erase" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "retry_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EvidenceMessage_pkey" PRIMARY KEY ("guild_id","message_id")
);

-- CreateIndex
CREATE INDEX "EvidenceMessage_guild_id_infraction_id_idx" ON "EvidenceMessage"("guild_id", "infraction_id");

-- CreateIndex
CREATE INDEX "InfractionEvidence_guild_id_message_id_idx" ON "InfractionEvidence"("guild_id", "message_id");
