-- Stage 6: Independent PostgreSQL Repository for Content & Career (#38-#43 + #60-#67)
CREATE SCHEMA IF NOT EXISTS app_runtime;

-- 1. Contents table (3-stage review state machine + optimistic lock version)
CREATE TABLE IF NOT EXISTS app_runtime.contents (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('psychology', 'learning', 'career', 'policy', 'culture', 'five_edu', 'role_model', 'parent', 'teacher')),
  type TEXT NOT NULL CHECK (type IN ('article', 'video', 'audio')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  cover_url TEXT,
  video_url TEXT,
  duration INTEGER CHECK (duration IS NULL OR duration >= 0),
  minutes INTEGER NOT NULL CHECK (minutes >= 1),
  source TEXT NOT NULL,
  author TEXT NOT NULL,
  license TEXT NOT NULL,
  age_label TEXT NOT NULL DEFAULT '初中—高中',
  status TEXT NOT NULL CHECK (status IN ('draft', 'ai_pending', 'ai_passed', 'ai_blocked', 'team_review', 'tri_party_review', 'published', 'rejected', 'offline')),
  tags TEXT[] NOT NULL DEFAULT '{}',
  takeaways TEXT[] NOT NULL DEFAULT '{}',
  reviewed_by TEXT,
  published_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS contents_tenant_status_channel_pub_idx
  ON app_runtime.contents (tenant_id, status, channel, published_at DESC);
CREATE INDEX IF NOT EXISTS contents_tenant_sort_created_idx
  ON app_runtime.contents (tenant_id, sort_order ASC, created_at DESC);

-- 2. Append-only Content Review History table
CREATE TABLE IF NOT EXISTS app_runtime.content_review_logs (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  content_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('ai', 'team', 'tri_party')),
  result TEXT NOT NULL CHECK (result IN ('pass', 'reject')),
  reviewer_id TEXT,
  reviewer_name TEXT NOT NULL,
  reason TEXT,
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS content_review_logs_content_seq_idx
  ON app_runtime.content_review_logs (tenant_id, content_id, seq ASC);

-- 3. Career Cards table
CREATE TABLE IF NOT EXISTS app_runtime.career_cards (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('industry', 'job', 'major', 'person')),
  title TEXT NOT NULL,
  tagline TEXT NOT NULL,
  region TEXT NOT NULL,
  sections JSONB NOT NULL DEFAULT '[]'::jsonb,
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS career_cards_tenant_type_sort_idx
  ON app_runtime.career_cards (tenant_id, type, sort_order ASC);

-- 4. Content Collections table
CREATE TABLE IF NOT EXISTS app_runtime.content_collections (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  intro TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('psychology', 'learning', 'career', 'policy', 'culture', 'five_edu', 'role_model', 'parent', 'teacher')),
  content_ids TEXT[] NOT NULL DEFAULT '{}',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS content_collections_tenant_sort_idx
  ON app_runtime.content_collections (tenant_id, sort_order ASC);

-- 5. Content Favorites table (per-user toggle, ordered by seq DESC)
CREATE TABLE IF NOT EXISTS app_runtime.content_favorites (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  user_id TEXT NOT NULL,
  content_id TEXT NOT NULL,
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, content_id)
);
CREATE INDEX IF NOT EXISTS content_favorites_user_seq_idx
  ON app_runtime.content_favorites (tenant_id, user_id, seq DESC);

-- 6. Content Completions table (idempotent monotonic completion per user)
CREATE TABLE IF NOT EXISTS app_runtime.content_completions (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  user_id TEXT NOT NULL,
  content_id TEXT NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, content_id)
);
CREATE INDEX IF NOT EXISTS content_completions_content_idx
  ON app_runtime.content_completions (tenant_id, content_id);

-- 7. Content Feedbacks table (per-user useful vote upsert)
CREATE TABLE IF NOT EXISTS app_runtime.content_feedbacks (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  user_id TEXT NOT NULL,
  content_id TEXT NOT NULL,
  useful BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, content_id)
);
CREATE INDEX IF NOT EXISTS content_feedbacks_content_idx
  ON app_runtime.content_feedbacks (tenant_id, content_id);

-- 8. Enforce ENABLE + FORCE RLS and single NULLIF policy (drop prior policies first to prevent permissive OR union)
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'contents',
    'content_review_logs',
    'career_cards',
    'content_collections',
    'content_favorites',
    'content_completions',
    'content_feedbacks'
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

-- 9. Least-privilege grants for yunling_app (protect cnt.content_source & cnt.content_discovery read-only access)
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;

GRANT SELECT, INSERT, UPDATE ON
  app_runtime.contents,
  app_runtime.career_cards,
  app_runtime.content_collections,
  app_runtime.content_feedbacks
TO yunling_app;
REVOKE DELETE, TRUNCATE ON
  app_runtime.contents,
  app_runtime.career_cards,
  app_runtime.content_collections,
  app_runtime.content_feedbacks
FROM yunling_app;

GRANT SELECT, INSERT ON
  app_runtime.content_review_logs,
  app_runtime.content_completions
TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON
  app_runtime.content_review_logs,
  app_runtime.content_completions
FROM yunling_app;

GRANT SELECT, INSERT, DELETE ON app_runtime.content_favorites TO yunling_app;
REVOKE UPDATE, TRUNCATE ON app_runtime.content_favorites FROM yunling_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;

GRANT USAGE ON SCHEMA cnt TO yunling_app;
GRANT SELECT ON cnt.content_source, cnt.content_discovery TO yunling_app;
