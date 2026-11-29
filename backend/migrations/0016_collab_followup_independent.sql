-- Stage 9: Independent PostgreSQL Repository for Appointments (#88-#92), Home-School Notes (#93-#95), Class Pushes & Follow-Ups (#96-#98)
CREATE SCHEMA IF NOT EXISTS app_runtime;

-- 1. Counseling Appointment Slots table (row-locked via FOR UPDATE during booking/cancellation)
CREATE TABLE IF NOT EXISTS app_runtime.appointment_slots (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  counselor_id TEXT NOT NULL,
  counselor_name TEXT NOT NULL,
  slot_date DATE NOT NULL,
  slot_time TEXT NOT NULL,
  place TEXT NOT NULL,
  available BOOLEAN NOT NULL DEFAULT true,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS appointment_slots_tenant_school_date_idx
  ON app_runtime.appointment_slots (tenant_id, school_id, slot_date ASC, slot_time ASC, id ASC);
CREATE INDEX IF NOT EXISTS appointment_slots_tenant_counselor_idx
  ON app_runtime.appointment_slots (tenant_id, counselor_id, slot_date ASC);

-- 2. Counseling Appointments table (partial unique index prevents double-booking active slots; zero plaintext note columns)
CREATE TABLE IF NOT EXISTS app_runtime.appointments (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  counselor_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  topic TEXT NOT NULL CHECK (topic IN ('study', 'mood', 'peer', 'family', 'other')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'done', 'cancelled')),
  note_ciphertext TEXT,
  note_iv TEXT,
  note_tag TEXT,
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  confirmed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_appointments_active_slot
  ON app_runtime.appointments (tenant_id, slot_id)
  WHERE status IN ('pending', 'confirmed');
CREATE INDEX IF NOT EXISTS appointments_tenant_student_created_idx
  ON app_runtime.appointments (tenant_id, student_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS appointments_tenant_school_counselor_idx
  ON app_runtime.appointments (tenant_id, school_id, counselor_id, created_at DESC, id DESC);

-- 3. Home-School Notes table (zero plaintext content columns; AES-256-GCM + HKDF domain collab_followup + mandatory AAD)
CREATE TABLE IF NOT EXISTS app_runtime.home_school_notes (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  from_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('praise', 'remind', 'invite', 'care')),
  content_ciphertext TEXT NOT NULL,
  content_iv TEXT NOT NULL,
  content_tag TEXT NOT NULL,
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  read_at TIMESTAMPTZ,
  replied_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS home_school_notes_tenant_student_created_idx
  ON app_runtime.home_school_notes (tenant_id, student_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS home_school_notes_tenant_class_created_idx
  ON app_runtime.home_school_notes (tenant_id, school_id, class_id, created_at DESC, id DESC);

-- 4. Home-School Note Replies table (append-only; zero plaintext body columns; UPDATE/DELETE/TRUNCATE revoked from yunling_app)
CREATE TABLE IF NOT EXISTS app_runtime.home_school_note_replies (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  note_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  guardian_id TEXT NOT NULL,
  body_ciphertext TEXT NOT NULL,
  body_iv TEXT NOT NULL,
  body_tag TEXT NOT NULL,
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS home_school_note_replies_tenant_note_seq_idx
  ON app_runtime.home_school_note_replies (tenant_id, note_id, seq DESC);

-- 5. Class Pushes table (append-only; UPDATE/DELETE/TRUNCATE revoked from yunling_app)
CREATE TABLE IF NOT EXISTS app_runtime.class_pushes (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  content_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  teacher_name TEXT NOT NULL,
  message TEXT,
  base_completed_count INTEGER NOT NULL DEFAULT 0 CHECK (base_completed_count >= 0),
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS class_pushes_tenant_class_created_idx
  ON app_runtime.class_pushes (tenant_id, class_id, created_at DESC, seq DESC);

-- 6. Enforce ENABLE + FORCE RLS and single NULLIF policy on all 5 new tables (drop existing policies first)
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'appointment_slots',
    'appointments',
    'home_school_notes',
    'home_school_note_replies',
    'class_pushes'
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

-- 7. Least-privilege grants for yunling_app
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;

-- Slots, appointments, and home-school notes allow SELECT/INSERT/UPDATE (for status/version/read_at transitions), forbid DELETE/TRUNCATE
GRANT SELECT, INSERT, UPDATE ON
  app_runtime.appointment_slots,
  app_runtime.appointments,
  app_runtime.home_school_notes
TO yunling_app;
REVOKE DELETE, TRUNCATE ON
  app_runtime.appointment_slots,
  app_runtime.appointments,
  app_runtime.home_school_notes
FROM yunling_app;

-- Note replies and class pushes are strictly append-only
GRANT SELECT, INSERT ON
  app_runtime.home_school_note_replies,
  app_runtime.class_pushes
TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON
  app_runtime.home_school_note_replies,
  app_runtime.class_pushes
FROM yunling_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;
