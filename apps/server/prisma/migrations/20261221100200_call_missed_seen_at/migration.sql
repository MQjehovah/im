-- 未接来电已读时间；历史未接收口为已查看，避免上线后产生大量旧角标
ALTER TABLE "Call" ADD COLUMN "missedSeenAt" TIMESTAMP(3);

UPDATE "Call"
SET "missedSeenAt" = CURRENT_TIMESTAMP
WHERE "status" IN ('missed', 'cancelled', 'ended', 'rejected');

-- 存量过期振铃静默收口为 missed：不写系统消息、不推送；未满 60 秒的保持 ringing 且 missedSeenAt 为 NULL
UPDATE "Call"
SET "status" = 'missed',
    "endedAt" = "createdAt" + interval '60 seconds',
    "missedSeenAt" = CURRENT_TIMESTAMP
WHERE "status" = 'ringing'
  AND "createdAt" < CURRENT_TIMESTAMP - interval '60 seconds';
