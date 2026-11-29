-- Stage 7: Independent PostgreSQL Repository for AI Companion (#44) & Growth Circles (#45-#50, #118)
-- Also absorbs Stage 6 R1 hardening: explicit REVOKE write privileges on cnt.content_source & cnt.content_discovery from yunling_app.
CREATE SCHEMA IF NOT EXISTS app_runtime;

-- 1. AI Sessions table (30-day automatic expiration window)
CREATE TABLE IF NOT EXISTS app_runtime.ai_sessions (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  turn_count INTEGER NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'crisis_stopped')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '30 days'),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS ai_sessions_tenant_user_exp_idx
  ON app_runtime.ai_sessions (tenant_id, user_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS ai_sessions_tenant_exp_idx
  ON app_runtime.ai_sessions (tenant_id, expires_at);

-- 2. AI Messages table (zero plaintext dialogue columns; AES-256-GCM envelope + HKDF domain ai_companion + mandatory AAD + 30-day TTL)
CREATE TABLE IF NOT EXISTS app_runtime.ai_messages (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content_ciphertext TEXT NOT NULL,
  content_iv TEXT NOT NULL,
  content_tag TEXT NOT NULL,
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  crisis_triggered BOOLEAN NOT NULL DEFAULT false,
  model TEXT NOT NULL DEFAULT 'local-rag-v1',
  prompt_version TEXT NOT NULL DEFAULT 'v1',
  sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '30 days'),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS ai_messages_tenant_session_exp_seq_idx
  ON app_runtime.ai_messages (tenant_id, session_id, expires_at, seq ASC);
CREATE INDEX IF NOT EXISTS ai_messages_tenant_exp_idx
  ON app_runtime.ai_messages (tenant_id, expires_at);

-- 3. Growth Circles table
CREATE TABLE IF NOT EXISTS app_runtime.circles (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('class', 'topic', 'activity')),
  name TEXT NOT NULL,
  intro TEXT NOT NULL DEFAULT '',
  class_id TEXT,
  member_count INTEGER NOT NULL DEFAULT 0 CHECK (member_count >= 0),
  rules TEXT[] NOT NULL DEFAULT '{}',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS circles_tenant_sort_idx
  ON app_runtime.circles (tenant_id, sort_order ASC, id ASC);

-- 4. Circle Posts table (includes replies via parent_id, likes_count, and optimistic lock version)
CREATE TABLE IF NOT EXISTS app_runtime.circle_posts (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  circle_id TEXT NOT NULL,
  parent_id TEXT,
  author_id TEXT NOT NULL,
  nickname TEXT NOT NULL,
  avatar_seed INTEGER NOT NULL DEFAULT 0,
  is_teacher BOOLEAN NOT NULL DEFAULT false,
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'published', 'rejected', 'removed')),
  moderation_why TEXT CHECK (moderation_why IS NULL OR moderation_why IN ('new_user', 'reported', 'keyword')),
  report_reason TEXT CHECK (report_reason IS NULL OR report_reason IN ('bullying', 'privacy', 'ad', 'self_harm', 'other')),
  likes_count INTEGER NOT NULL DEFAULT 0 CHECK (likes_count >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS circle_posts_tenant_circle_status_created_idx
  ON app_runtime.circle_posts (tenant_id, circle_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS circle_posts_tenant_parent_created_idx
  ON app_runtime.circle_posts (tenant_id, parent_id, created_at ASC)
  WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS circle_posts_tenant_author_idx
  ON app_runtime.circle_posts (tenant_id, author_id);
CREATE INDEX IF NOT EXISTS circle_posts_tenant_moderation_idx
  ON app_runtime.circle_posts (tenant_id, moderation_why, status, created_at DESC)
  WHERE moderation_why IS NOT NULL;

-- 5. Circle Post Likes table (atomic per-user like state)
CREATE TABLE IF NOT EXISTS app_runtime.circle_post_likes (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  post_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, post_id, user_id)
);
CREATE INDEX IF NOT EXISTS circle_post_likes_tenant_user_idx
  ON app_runtime.circle_post_likes (tenant_id, user_id);

-- 6. Circle Post Reports table
CREATE TABLE IF NOT EXISTS app_runtime.circle_post_reports (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  reporter_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('bullying', 'privacy', 'ad', 'self_harm', 'other')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS circle_post_reports_tenant_post_idx
  ON app_runtime.circle_post_reports (tenant_id, post_id, created_at DESC);

-- 7. Circle Moderation Logs table (append-only; UPDATE/DELETE/TRUNCATE revoked from yunling_app)
CREATE TABLE IF NOT EXISTS app_runtime.circle_moderation_logs (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  moderator_id TEXT NOT NULL,
  moderator_role TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('approve', 'reject', 'remove')),
  from_status TEXT NOT NULL CHECK (from_status IN ('pending_review', 'published', 'rejected', 'removed')),
  to_status TEXT NOT NULL CHECK (to_status IN ('pending_review', 'published', 'rejected', 'removed')),
  prev_version INTEGER NOT NULL,
  new_version INTEGER NOT NULL,
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS circle_moderation_logs_tenant_post_seq_idx
  ON app_runtime.circle_moderation_logs (tenant_id, post_id, seq ASC);

-- 8. Enforce ENABLE + FORCE RLS and single NULLIF policy on all 7 new tables (drop existing policies first)
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'ai_sessions',
    'ai_messages',
    'circles',
    'circle_posts',
    'circle_post_likes',
    'circle_post_reports',
    'circle_moderation_logs'
  ] LOOP
    EXECUTE format('ALTER TABLE app_runtime.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE app_runtime.%I FORCE ROW LEVEL SECURITY', tbl);

    FOR pol IN
      SELECT policyname FROM pg_policies
      WHERE schemaname = 'app_runtime' AND tablename = tbl
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON app_runtime.%I', pol.policyname, tbl);
    END LOOP;

    EXECUTE format(
      $p$CREATE POLICY p_tenant_isolation ON app_runtime.%I
         USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
         WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))$p$,
      tbl
    );
  END LOOP;
END $$;

-- 9. Least-privilege grants for yunling_app
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;

-- AI sessions & messages allow DELETE for 30-day scheduled physical purge, but forbid TRUNCATE
GRANT SELECT, INSERT, UPDATE, DELETE ON
  app_runtime.ai_sessions,
  app_runtime.ai_messages
TO yunling_app;
REVOKE TRUNCATE ON
  app_runtime.ai_sessions,
  app_runtime.ai_messages
FROM yunling_app;

-- Circles, posts & reports forbid DELETE/TRUNCATE
GRANT SELECT, INSERT, UPDATE ON
  app_runtime.circles,
  app_runtime.circle_posts,
  app_runtime.circle_post_reports
TO yunling_app;
REVOKE DELETE, TRUNCATE ON
  app_runtime.circles,
  app_runtime.circle_posts,
  app_runtime.circle_post_reports
FROM yunling_app;

-- Post likes allow SELECT/INSERT/DELETE for atomic toggle, forbid UPDATE/TRUNCATE
GRANT SELECT, INSERT, DELETE ON app_runtime.circle_post_likes TO yunling_app;
REVOKE UPDATE, TRUNCATE ON app_runtime.circle_post_likes FROM yunling_app;

-- Moderation logs are strictly append-only
GRANT SELECT, INSERT ON app_runtime.circle_moderation_logs TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON app_runtime.circle_moderation_logs FROM yunling_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;

-- 10. Stage 6 R1 hardening: explicitly revoke write privileges on cnt.content_source & cnt.content_discovery from yunling_app
GRANT USAGE ON SCHEMA cnt TO yunling_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON cnt.content_source, cnt.content_discovery FROM yunling_app;
GRANT SELECT ON cnt.content_source, cnt.content_discovery TO yunling_app;
