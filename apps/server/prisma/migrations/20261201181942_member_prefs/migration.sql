-- AlterTable
ALTER TABLE "ConversationMember" ADD COLUMN     "markedAt" TIMESTAMP(3),
ADD COLUMN     "mutedUntil" TIMESTAMP(3),
ADD COLUMN     "pinnedAt" TIMESTAMP(3);
