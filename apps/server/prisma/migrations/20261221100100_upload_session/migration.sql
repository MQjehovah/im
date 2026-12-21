-- 分片上传会话（普通文件 8MB 分片，S3 Multipart）
CREATE TABLE "Upload" (
  "id" TEXT NOT NULL,
  "uploaderId" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'file',
  "name" TEXT NOT NULL,
  "mime" TEXT NOT NULL,
  "size" INTEGER NOT NULL,
  "width" INTEGER,
  "height" INTEGER,
  "duration" INTEGER,
  "objectKey" TEXT NOT NULL,
  "s3UploadId" TEXT NOT NULL,
  "partSize" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attachmentId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Upload_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Upload_uploaderId_status_idx" ON "Upload"("uploaderId", "status");
CREATE INDEX "Upload_status_expiresAt_idx" ON "Upload"("status", "expiresAt");
