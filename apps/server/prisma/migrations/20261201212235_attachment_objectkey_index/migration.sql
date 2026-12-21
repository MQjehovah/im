-- DropIndex
DROP INDEX "Attachment_objectKey_key";

-- CreateIndex
CREATE INDEX "Attachment_objectKey_idx" ON "Attachment"("objectKey");
