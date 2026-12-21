-- 个人隐藏会话：只影响当前成员的会话列表与搜索，不影响会话历史与其他成员
ALTER TABLE "ConversationMember" ADD COLUMN "hiddenAt" TIMESTAMP(3);
