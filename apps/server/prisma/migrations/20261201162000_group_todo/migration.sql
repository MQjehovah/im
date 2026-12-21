-- CreateTable
CREATE TABLE "GroupTodo" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "assigneeId" TEXT,
    "done" BOOLEAN NOT NULL DEFAULT false,
    "doneBy" TEXT,
    "doneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupTodo_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GroupTodo_conversationId_done_createdAt_idx" ON "GroupTodo"("conversationId", "done", "createdAt");
