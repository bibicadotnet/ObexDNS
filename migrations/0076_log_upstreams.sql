-- Migration 0076: dictionary for logs.upstream.
-- Every log row used to carry the full upstream URL (a DoH URL with its path, or a long sdns:// stamp), repeated
-- for each query. New rows store the id of the URL in this table instead (as text, in the same column); rows
-- written earlier keep the URL and are still shown as before. Old rows disappear with log retention.
CREATE TABLE IF NOT EXISTS log_upstreams (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL UNIQUE
);
