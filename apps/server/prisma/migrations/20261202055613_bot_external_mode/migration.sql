-- AlterTable
ALTER TABLE "Bot" ADD COLUMN     "appId" TEXT,
ADD COLUMN     "mode" TEXT NOT NULL DEFAULT 'external',
ADD COLUMN     "webhookSecret" TEXT,
ADD COLUMN     "webhookUrl" TEXT;

-- CreateIndex
CREATE INDEX "Bot_appId_idx" ON "Bot"("appId");
