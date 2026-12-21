-- 用户在线状态与自定义状态：每人一行，在线与否仍由连接注册表判定
CREATE TABLE "UserPresence" (
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'online',
    "customStatus" TEXT,
    "customEmoji" TEXT,
    "customExpiresAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserPresence_pkey" PRIMARY KEY ("userId")
);
