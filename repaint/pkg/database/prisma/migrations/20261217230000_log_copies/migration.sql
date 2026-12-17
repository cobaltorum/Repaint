-- AlterTable
ALTER TABLE "Infraction" ADD COLUMN     "log_copy_urls" TEXT[] DEFAULT ARRAY[]::TEXT[];

