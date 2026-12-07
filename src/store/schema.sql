CREATE TABLE IF NOT EXISTS oauth_tokens (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  access_token  TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  scopes        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS watched_accounts (
  username         TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL,
  since_id         TEXT,
  last_verified_at TEXT
);

CREATE TABLE IF NOT EXISTS matches (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  tweet_id         TEXT NOT NULL,
  spammer_id       TEXT NOT NULL,
  spammer_username TEXT NOT NULL,
  watched_user_id  TEXT NOT NULL,
  keyword          TEXT NOT NULL,
  action           TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending',
  matched_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS matches_status_idx ON matches (status);
CREATE UNIQUE INDEX IF NOT EXISTS matches_tweet_idx ON matches (tweet_id);

CREATE TABLE IF NOT EXISTS actioned_users (
  user_id     TEXT PRIMARY KEY,
  action      TEXT NOT NULL,
  actioned_at TEXT NOT NULL,
  undone_at   TEXT
);
CREATE INDEX IF NOT EXISTS actioned_at_idx ON actioned_users (actioned_at);

CREATE TABLE IF NOT EXISTS protected_users (user_id TEXT PRIMARY KEY);

CREATE TABLE IF NOT EXISTS block_queue (
  match_id   INTEGER PRIMARY KEY REFERENCES matches (id),
  status     TEXT NOT NULL DEFAULT 'pending',
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS follow_allowlist (
  user_id      TEXT PRIMARY KEY,
  refreshed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spend_ledger (
  utc_day  TEXT PRIMARY KEY,
  cost_usd REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS poller_lease (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  holder     TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS seen_replies (
  tweet_id         TEXT PRIMARY KEY,
  author_id        TEXT NOT NULL,
  watched_user_id  TEXT NOT NULL,
  text_hash        TEXT NOT NULL,
  parent_tweet_id  TEXT,
  reply_created_at TEXT,
  parent_created_at TEXT,
  matched_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS seen_replies_author_idx ON seen_replies (author_id);
CREATE INDEX IF NOT EXISTS seen_replies_hash_idx ON seen_replies (text_hash);
CREATE INDEX IF NOT EXISTS seen_replies_matched_idx ON seen_replies (matched_at);

CREATE TABLE IF NOT EXISTS not_spam (
  user_id    TEXT PRIMARY KEY,
  decided_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  match_id   INTEGER
);

CREATE TABLE IF NOT EXISTS review_decisions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id         INTEGER NOT NULL,
  user_id          TEXT NOT NULL,
  decision         TEXT NOT NULL,
  intended_action  TEXT NOT NULL,
  keyword          TEXT,
  score            REAL,
  score_breakdown  TEXT,
  decided_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS review_decisions_user_idx ON review_decisions (user_id);

CREATE TABLE IF NOT EXISTS match_scores (
  match_id        INTEGER PRIMARY KEY REFERENCES matches (id),
  score           REAL NOT NULL,
  decision        TEXT NOT NULL,
  breakdown_json  TEXT NOT NULL
);
