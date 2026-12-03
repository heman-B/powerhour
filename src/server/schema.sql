CREATE TABLE company (
  id INTEGER PRIMARY KEY,
  register_id TEXT UNIQUE,
  domain TEXT UNIQUE,
  name_city TEXT UNIQUE,
  name TEXT,
  city TEXT,
  metro TEXT,
  employees TEXT,
  employees_min INTEGER,
  employees_max INTEGER,
  industry TEXT,
  about_company TEXT,
  state TEXT,
  country TEXT,
  ad_title TEXT,
  ad_since TEXT,
  ad_source TEXT,
  news_title TEXT,
  news_since TEXT,
  register_change TEXT,
  register_change_since TEXT,
  note TEXT,
  source_url TEXT,
  import_order INTEGER NOT NULL,
  blocked_at TEXT,
  blocked_reason TEXT,
  blocked_call_id INTEGER REFERENCES call(id),
  not_interested_at TEXT
) STRICT;

CREATE TABLE person (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES company(id),
  name TEXT NOT NULL,
  salutation TEXT,
  role TEXT,
  email TEXT,
  contact_no TEXT,
  also_at TEXT,
  note TEXT,
  UNIQUE (company_id, contact_no)
) STRICT;

CREATE TABLE number (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES company(id),
  person_id INTEGER REFERENCES person(id),
  e164 TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('direct', 'mobile', 'other', 'switchboard', 'learned')),
  no_answers INTEGER NOT NULL DEFAULT 0,
  archived TEXT NOT NULL DEFAULT 'none' CHECK (archived IN ('none', 'soft', 'hard')),
  archived_at TEXT,
  came_back INTEGER NOT NULL DEFAULT 0 CHECK (came_back IN (0, 1)),
  dead INTEGER NOT NULL DEFAULT 0 CHECK (dead IN (0, 1)),
  UNIQUE (company_id, e164)
) STRICT;

CREATE TABLE session (
  id INTEGER PRIMARY KEY,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  icps TEXT NOT NULL,
  both_sides INTEGER NOT NULL CHECK (both_sides IN (0, 1)),
  state TEXT NOT NULL,
  goal_conversations INTEGER,
  skill TEXT,
  fix TEXT,
  worst TEXT
) STRICT;

CREATE TABLE call (
  id INTEGER PRIMARY KEY,
  session_id INTEGER REFERENCES session(id),
  e164 TEXT NOT NULL,
  number_id INTEGER REFERENCES number(id),
  company_id INTEGER REFERENCES company(id),
  person_id INTEGER REFERENCES person(id),
  icp TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
  started_at TEXT NOT NULL,
  answered_at TEXT,
  ended_at TEXT,
  result TEXT CHECK (result IN ('no_answer', 'busy', 'dead', 'voicemail', 'talked', 'missed_in')),
  daypart TEXT CHECK (daypart IN ('early', 'midday', 'late')),
  weekday INTEGER CHECK (weekday BETWEEN 1 AND 7),
  audio_partial INTEGER NOT NULL DEFAULT 0 CHECK (audio_partial IN (0, 1)),
  note_missing INTEGER NOT NULL DEFAULT 0 CHECK (note_missing IN (0, 1)),
  transcript_mic TEXT,
  transcript_note TEXT,
  transcript_other TEXT,
  opener TEXT
) STRICT;

CREATE TABLE review (
  call_id INTEGER PRIMARY KEY REFERENCES call(id),
  ai TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  callback_at TEXT,
  who TEXT CHECK (who IN ('gatekeeper', 'prospect', 'both')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'changed')),
  change TEXT,
  reservation_uid TEXT,
  meeting_start TEXT,
  invite_sent_at TEXT,
  brief TEXT
) STRICT;

CREATE TABLE callback (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES company(id),
  person_id INTEGER REFERENCES person(id),
  number_id INTEGER NOT NULL REFERENCES number(id),
  due_at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agreed', 'missed_in')),
  done_call_id INTEGER REFERENCES call(id)
) STRICT;

CREATE TABLE pause (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES session(id),
  at TEXT NOT NULL,
  reason TEXT NOT NULL,
  resumed_at TEXT
) STRICT;

CREATE TABLE job (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('transcribe', 'review', 'fix', 'worst', 'prep', 'brief')),
  call_id INTEGER REFERENCES call(id),
  session_id INTEGER REFERENCES session(id),
  company_id INTEGER REFERENCES company(id),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT,
  started_at TEXT,
  error TEXT,
  CHECK ((call_id IS NOT NULL) + (session_id IS NOT NULL) + (company_id IS NOT NULL) = 1)
) STRICT;

CREATE TABLE prep (
  company_id INTEGER PRIMARY KEY REFERENCES company(id),
  input_hash TEXT NOT NULL,
  output TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE roleplay (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES session(id),
  mode TEXT NOT NULL CHECK (mode IN ('practice', 'replay')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  setup TEXT NOT NULL,
  turns TEXT NOT NULL,
  coaching TEXT
) STRICT;

CREATE TABLE setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- An ICP is a filter over company columns; the list columns are JSON string arrays, [] = any value.
-- excluded = JSON company ids it leaves to another ICP; one counts here again once no other ICP takes it.
CREATE TABLE icp (
  name TEXT PRIMARY KEY,
  employees_min INTEGER,
  employees_max INTEGER,
  industries TEXT NOT NULL,
  states TEXT NOT NULL,
  cities TEXT NOT NULL,
  countries TEXT NOT NULL,
  excluded TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
) STRICT;
