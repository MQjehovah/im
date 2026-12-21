-- 消息搜索：pg_trgm 三元组索引（中文没法用 PostgreSQL 自带的全文检索：没有空格分词）。
--
-- 查询走 `ILIKE '%关键词%'`；有了 pg_trgm 的 GIN 索引，前后都带 % 的模式也能走索引。
-- 关键约束：**这个迁移不能因为权限不足而失败**。
-- 生产库的账号可能没有 CREATE EXTENSION 权限，或者托管服务根本没提供 pg_trgm；
-- 那种情况下搜索功能仍然可用（退化成顺序扫描），只是数据量大时慢一些。
-- 所以扩展与索引都包在子事务里：失败只 RAISE WARNING 并跳过，迁移本身成功。
--
-- 只给 `Message.content->>'text'` 建表达式索引：
-- 它是 Prisma schema 表达不了的对象（迁移里手写），Prisma 的 diff 会忽略它；
-- 如果在这里顺手建普通列索引（例如 Attachment.name），`prisma migrate dev` 会把它当成
-- schema 里没有的多余对象，下次自动生成一条 DROP INDEX——所以附件文件名走顺序扫描即可。
--
-- 这里不依赖任何 dev 环境的东西（没有 shadow db、没有本地路径），`prisma migrate deploy` 可直跑。

DO $$
BEGIN
  -- 1) 装扩展。pg_trgm 在 PG13+ 是 trusted extension，
  --    库的 owner / 有 CREATE 权限的角色通常可以装；装不上就降级。
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'pg_trgm 扩展安装失败（%）：消息搜索退化为全表 ILIKE 扫描', SQLERRM;
  END;

  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    RAISE WARNING 'pg_trgm 不可用：跳过 Message 正文的三元组索引（搜索仍可用）';
    RETURN;
  END IF;

  -- 2) 正文表达式索引：与查询里的 `content->>'text' ILIKE ...` 完全对应。
  --    jsonb ->> 取出的是 text，gin_trgm_ops 直接可用。
  BEGIN
    CREATE INDEX IF NOT EXISTS "Message_content_text_trgm_idx"
      ON "Message" USING gin ((("content" ->> 'text')) gin_trgm_ops);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'Message 正文三元组索引创建失败（%）：搜索仍可用，只是不走索引', SQLERRM;
  END;
END $$;
