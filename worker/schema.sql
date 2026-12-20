-- سكيما سيرفر الإشعارات (D1) — نسخة لكل مكتب.
-- التنفيذ: npx wrangler d1 execute <db> --remote --file worker/schema.sql --config <config>

CREATE TABLE IF NOT EXISTS devices (
  device     TEXT PRIMARY KEY,
  endpoint   TEXT NOT NULL,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS followups (
  id         TEXT PRIMARY KEY,
  device     TEXT NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  due_at     INTEGER NOT NULL,
  notify_at  INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at    INTEGER,
  shown_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_followups_device ON followups(device);
CREATE INDEX IF NOT EXISTS idx_followups_due ON followups(notify_at) WHERE sent_at IS NULL;

-- النسخ التجريبية: أول وقت بداية لكل مكتب (مفتاح واحد لكل نسخة)
CREATE TABLE IF NOT EXISTS trials (
  key        TEXT PRIMARY KEY,
  start_at   INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- حد محاولات لوحة الإدارة (5 غلط => قفل 15 دقيقة)
CREATE TABLE IF NOT EXISTS admin_attempts (
  ip            TEXT PRIMARY KEY,
  fails         INTEGER NOT NULL DEFAULT 0,
  blocked_until INTEGER NOT NULL DEFAULT 0
);

-- أكواد التفعيل: كود لكل مكتب، مربوط بجهاز واحد
CREATE TABLE IF NOT EXISTS licenses (
  key          TEXT PRIMARY KEY,
  code         TEXT NOT NULL,
  device_id    TEXT,
  activated_at INTEGER NOT NULL DEFAULT 0,
  revoked      INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL
);
