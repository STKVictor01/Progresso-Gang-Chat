-- Conexões privadas: amizades, bloqueios, privacidade, mensagens diretas e denúncias.
-- As mensagens diretas usam a tabela messages com o canal 'dm:<id>'.
DO $schema$ BEGIN
PERFORM set_config('search_path','progresso_gang, pg_catalog',true);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at bigint;
CREATE TABLE IF NOT EXISTS friendships (user_a text NOT NULL REFERENCES users(id), user_b text NOT NULL REFERENCES users(id), requester_id text NOT NULL, status text NOT NULL CHECK(status IN ('pending','accepted')), created_at bigint NOT NULL, updated_at bigint NOT NULL, PRIMARY KEY(user_a,user_b), CHECK(user_a<user_b));
CREATE INDEX IF NOT EXISTS friendships_user_b ON friendships(user_b);
CREATE TABLE IF NOT EXISTS user_blocks (blocker_id text NOT NULL REFERENCES users(id), blocked_id text NOT NULL REFERENCES users(id), created_at bigint NOT NULL, PRIMARY KEY(blocker_id,blocked_id));
CREATE INDEX IF NOT EXISTS user_blocks_blocked ON user_blocks(blocked_id);
CREATE TABLE IF NOT EXISTS user_privacy (user_id text PRIMARY KEY REFERENCES users(id), friend_requests text NOT NULL DEFAULT 'everyone', messages text NOT NULL DEFAULT 'everyone', calls text NOT NULL DEFAULT 'friends', status text NOT NULL DEFAULT 'online');
CREATE TABLE IF NOT EXISTS dm_conversations (id text PRIMARY KEY, user_a text NOT NULL REFERENCES users(id), user_b text NOT NULL REFERENCES users(id), created_at bigint NOT NULL, last_message_at bigint, UNIQUE(user_a,user_b), CHECK(user_a<user_b));
CREATE TABLE IF NOT EXISTS dm_members (conversation_id text NOT NULL REFERENCES dm_conversations(id), user_id text NOT NULL REFERENCES users(id), last_read_id bigint NOT NULL DEFAULT 0, muted integer NOT NULL DEFAULT 0, PRIMARY KEY(conversation_id,user_id));
CREATE INDEX IF NOT EXISTS dm_members_user ON dm_members(user_id);
CREATE TABLE IF NOT EXISTS user_reports (id text PRIMARY KEY, reporter_id text NOT NULL REFERENCES users(id), target_id text NOT NULL REFERENCES users(id), reason text NOT NULL, details text NOT NULL DEFAULT '', message_text text, created_at bigint NOT NULL, resolved_at bigint);
ALTER TABLE friendships ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_privacy ENABLE ROW LEVEL SECURITY;
ALTER TABLE dm_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE dm_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON friendships, user_blocks, user_privacy, dm_conversations, dm_members, user_reports FROM PUBLIC, anon, authenticated;
END $schema$;
