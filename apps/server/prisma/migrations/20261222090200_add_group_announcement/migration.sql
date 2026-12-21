-- 群公告与已读回执：Conversation.announcement 仍是「当前置顶已发布公告正文」的兼容镜像
CREATE TABLE "GroupAnnouncement" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'published',
    "publishAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "pinned" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GroupAnnouncement_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "GroupAnnouncementRead" (
    "announcementId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupAnnouncementRead_pkey" PRIMARY KEY ("announcementId", "userId")
);

CREATE INDEX "GroupAnnouncement_conversationId_createdAt_idx"
    ON "GroupAnnouncement"("conversationId", "createdAt");

CREATE INDEX "GroupAnnouncement_status_publishAt_idx"
    ON "GroupAnnouncement"("status", "publishAt");

ALTER TABLE "GroupAnnouncementRead"
    ADD CONSTRAINT "GroupAnnouncementRead_announcementId_fkey"
    FOREIGN KEY ("announcementId") REFERENCES "GroupAnnouncement"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- 存量回填：把非空的 Conversation.announcement 变成一条已发布且置顶的公告。
-- id 用 md5 保证同一会话同一条旧公告得到确定性唯一值，ON CONFLICT 让重复执行也安全。
INSERT INTO "GroupAnnouncement" ("id","conversationId","authorId","content","status","pinned","publishedAt","createdAt","updatedAt")
SELECT md5("id" || ':' || "announcement"), "id", COALESCE("ownerId", ''), "announcement", 'published', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Conversation"
WHERE "announcement" IS NOT NULL AND btrim("announcement") <> ''
ON CONFLICT ("id") DO NOTHING;
