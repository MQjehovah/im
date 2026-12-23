-- 用户 SSO 刷新令牌托管（密文），供后端插件代用户换取 RAG / Agent 下游令牌
CREATE TABLE "SsoCredential" (
    "userId" TEXT NOT NULL,
    "refreshCipher" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SsoCredential_pkey" PRIMARY KEY ("userId")
);
