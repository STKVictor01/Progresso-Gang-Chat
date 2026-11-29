-- Conexões: amizades, bloqueios, privacidade/status, conversas privadas, leituras e denúncias.
-- Também habilita a edição de mensagens. As mensagens privadas continuam na tabela messages,
-- com o canal "dm:<id>:<id>"; o servidor só entrega cada conversa aos dois participantes.
BEGIN;
CREATE TABLE IF NOT EXISTS progresso_gang.friendships (
  user_a text NOT NULL REFERENCES progresso_gang.users(id),
  user_b text NOT NULL REFERENCES progresso_gang.users(id),
  requested_by text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','accepted')),
  created_at bigint NOT NULL,
  accepted_at bigint,
  PRIMARY KEY (user_a, user_b),
  CHECK (user_a < user_b)
);
CREATE INDEX IF NOT EXISTS friendships_user_b_idx ON progresso_gang.friendships(user_b);
CREATE TABLE IF NOT EXISTS progresso_gang.user_blocks (
  blocker_id text NOT NULL REFERENCES progresso_gang.users(id),
  blocked_id text NOT NULL REFERENCES progresso_gang.users(id),
  created_at bigint NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS user_blocks_blocked_idx ON progresso_gang.user_blocks(blocked_id);
CREATE TABLE IF NOT EXISTS progresso_gang.connection_settings (
  user_id text PRIMARY KEY REFERENCES progresso_gang.users(id),
  friend_requests text NOT NULL DEFAULT 'everyone' CHECK (friend_requests IN ('everyone','nobody')),
  direct_messages text NOT NULL DEFAULT 'friends' CHECK (direct_messages IN ('friends','everyone')),
  calls text NOT NULL DEFAULT 'friends' CHECK (calls IN ('friends','nobody')),
  availability text NOT NULL DEFAULT 'online' CHECK (availability IN ('online','away','busy'))
);
CREATE TABLE IF NOT EXISTS progresso_gang.dm_threads (
  channel text PRIMARY KEY,
  user_a text NOT NULL REFERENCES progresso_gang.users(id),
  user_b text NOT NULL REFERENCES progresso_gang.users(id),
  created_at bigint NOT NULL,
  last_message_id bigint,
  last_message_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS dm_threads_user_a_idx ON progresso_gang.dm_threads(user_a, last_message_at);
CREATE INDEX IF NOT EXISTS dm_threads_user_b_idx ON progresso_gang.dm_threads(user_b, last_message_at);
CREATE TABLE IF NOT EXISTS progresso_gang.dm_reads (
  user_id text NOT NULL REFERENCES progresso_gang.users(id),
  channel text NOT NULL,
  last_read_id bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, channel)
);
CREATE TABLE IF NOT EXISTS progresso_gang.user_reports (
  id text PRIMARY KEY,
  reporter_id text NOT NULL REFERENCES progresso_gang.users(id),
  reported_id text NOT NULL REFERENCES progresso_gang.users(id),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 5 AND 500),
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS user_reports_created_idx ON progresso_gang.user_reports(created_at DESC);
ALTER TABLE progresso_gang.messages ADD COLUMN IF NOT EXISTS edited_at bigint;
ALTER TABLE progresso_gang.friendships ENABLE ROW LEVEL SECURITY;
ALTER TABLE progresso_gang.user_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE progresso_gang.connection_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE progresso_gang.dm_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE progresso_gang.dm_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE progresso_gang.user_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON progresso_gang.friendships, progresso_gang.user_blocks, progresso_gang.connection_settings,
  progresso_gang.dm_threads, progresso_gang.dm_reads, progresso_gang.user_reports FROM PUBLIC, anon, authenticated;
COMMIT;
