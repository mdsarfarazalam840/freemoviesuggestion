-- Concurrency samples written by the presence Durable Object (one row per minute).
-- Only aggregate counts are stored so the live series can be charted and peaked.
CREATE TABLE IF NOT EXISTS analytics_live_samples (
  sampled_at INTEGER PRIMARY KEY,
  live_visitors INTEGER NOT NULL,
  live_sessions INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_analytics_live_samples_sampled_at
  ON analytics_live_samples (sampled_at);
