// Conexões: amizades, bloqueios, privacidade, conversas privadas (DMs), status e chamadas privadas.
// As DMs usam a tabela de mensagens com o canal "dm:<id menor>:<id maior>"; só os dois participantes
// leem ou escrevem nelas, inclusive administradores (a permissão de admin do servidor não vale aqui).
import { randomUUID } from 'node:crypto';
import { AccessToken } from 'livekit-server-sdk';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const key = value => value.normalize('NFKC').trim().toLocaleLowerCase('pt-BR');
const DEFAULTS = { friendRequests:'everyone', directMessages:'friends', calls:'friends', availability:'online' };
const CHOICES = { friendRequests:['everyone','nobody'], directMessages:['friends','everyone'], calls:['friends','nobody'], availability:['online','away','busy'] };
const RING_MS = 45000, TYPING_MS = 6000;

export const isDm = channel => typeof channel === 'string' && channel.startsWith('dm:');
export function dmChannel(a, b) { return 'dm:' + [a, b].sort().join(':'); }
export function dmParticipants(channel) {
  if (!isDm(channel)) return null;
  const parts = channel.slice(3).split(':');
  if (parts.length !== 2 || !parts.every(part => UUID.test(part)) || parts[0] >= parts[1]) return null;
  return parts;
}

export async function installConnections(app, { db, activity, online, idle, roomService, apiKey, apiSecret, serverUrl, readText }) {
  if (db.kind === 'sqlite') await db.exec(`
    CREATE TABLE IF NOT EXISTS friendships (user_a TEXT NOT NULL REFERENCES users(id), user_b TEXT NOT NULL REFERENCES users(id), requested_by TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','accepted')), created_at INTEGER NOT NULL, accepted_at INTEGER, PRIMARY KEY(user_a,user_b), CHECK(user_a < user_b));
    CREATE INDEX IF NOT EXISTS friendships_user_b_idx ON friendships(user_b);
    CREATE TABLE IF NOT EXISTS user_blocks (blocker_id TEXT NOT NULL REFERENCES users(id), blocked_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, PRIMARY KEY(blocker_id,blocked_id));
    CREATE INDEX IF NOT EXISTS user_blocks_blocked_idx ON user_blocks(blocked_id);
    CREATE TABLE IF NOT EXISTS connection_settings (user_id TEXT PRIMARY KEY REFERENCES users(id), friend_requests TEXT NOT NULL DEFAULT 'everyone' CHECK(friend_requests IN ('everyone','nobody')), direct_messages TEXT NOT NULL DEFAULT 'friends' CHECK(direct_messages IN ('friends','everyone')), calls TEXT NOT NULL DEFAULT 'friends' CHECK(calls IN ('friends','nobody')), availability TEXT NOT NULL DEFAULT 'online' CHECK(availability IN ('online','away','busy')));
    CREATE TABLE IF NOT EXISTS dm_threads (channel TEXT PRIMARY KEY, user_a TEXT NOT NULL REFERENCES users(id), user_b TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, last_message_id INTEGER, last_message_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS dm_threads_user_a_idx ON dm_threads(user_a,last_message_at);
    CREATE INDEX IF NOT EXISTS dm_threads_user_b_idx ON dm_threads(user_b,last_message_at);
    CREATE TABLE IF NOT EXISTS dm_reads (user_id TEXT NOT NULL REFERENCES users(id), channel TEXT NOT NULL, last_read_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,channel));
    CREATE TABLE IF NOT EXISTS user_reports (id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL REFERENCES users(id), reported_id TEXT NOT NULL REFERENCES users(id), reason TEXT NOT NULL, created_at INTEGER NOT NULL);`);
  // No PostgreSQL as tabelas vêm da migração 20261129120000_connections.sql; até lá, as Conexões ficam desativadas.
  const table = async name => db.kind === 'sqlite' || Boolean(await db.prepare("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=?").get(name));
  const enabled = (await Promise.all(['friendships','user_blocks','connection_settings','dm_threads','dm_reads','user_reports'].map(table))).every(Boolean);
  const unavailable = reply => reply.code(503).send({ error:'As Conexões ainda não foram ativadas no servidor.' });

  const pair = (a, b) => a < b ? [a, b] : [b, a];
  const activeUser = id => typeof id === 'string' && UUID.test(id) ? db.prepare('SELECT id,username FROM users WHERE id=? AND active=1').get(id) : null;
  async function settingsOf(userId) {
    const row = await db.prepare('SELECT friend_requests,direct_messages,calls,availability FROM connection_settings WHERE user_id=?').get(userId);
    return row ? { friendRequests:row.friend_requests, directMessages:row.direct_messages, calls:row.calls, availability:row.availability } : { ...DEFAULTS };
  }
  async function friendship(a, b) { const [x, y] = pair(a, b); return db.prepare('SELECT * FROM friendships WHERE user_a=? AND user_b=?').get(x, y); }
  async function blockedBetween(a, b) { return Boolean(await db.prepare('SELECT 1 AS ok FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)').get(a, b, b, a)); }
  async function areFriends(a, b) { return (await friendship(a, b))?.status === 'accepted'; }
  // Status visível: offline sem sinal há 45 s; "ocupado" e "ausente" escolhidos; ausente também com a aba parada.
  function statusOf(userId, availability) {
    const seen = online.get(userId);
    if (!seen || Date.now() - seen > 45000) return 'offline';
    if (availability === 'busy') return 'busy';
    if (availability === 'away' || idle.has(userId)) return 'away';
    return 'online';
  }
  // Quem pode o quê, sempre conferido aqui no servidor.
  async function allowed(kind, from, to) {
    if (from === to) return 'Você não pode fazer isso com a própria conta.';
    if (await blockedBetween(from, to)) return 'Não é possível interagir com esta pessoa.';
    const settings = await settingsOf(to);
    if (kind === 'request' && settings.friendRequests === 'nobody') return 'Esta pessoa não está recebendo pedidos de amizade.';
    if (kind === 'message' && settings.directMessages === 'friends' && !(await areFriends(from, to))) return 'Esta pessoa só recebe mensagens de amigos.';
    if (kind === 'call' && (settings.calls === 'nobody' || !(await areFriends(from, to)))) return settings.calls === 'nobody' ? 'Esta pessoa não está recebendo chamadas.' : 'Esta pessoa só recebe chamadas de amigos.';
    return '';
  }

  // ----- Acesso às conversas privadas (usado pelas rotas de mensagens, fixadas e anexos) -----
  async function dmAccess(channel, user, { write = false } = {}) {
    if (!enabled) return { ok:false, status:503, error:'As Conexões ainda não foram ativadas no servidor.' };
    const ids = dmParticipants(channel);
    if (!ids || !ids.includes(user.id)) return { ok:false, status:404, error:'Conversa não encontrada.' };
    const thread = await db.prepare('SELECT channel FROM dm_threads WHERE channel=?').get(channel);
    if (!thread) return { ok:false, status:404, error:'Conversa não encontrada.' };
    if (write) {
      const other = ids.find(id => id !== user.id);
      if (!(await activeUser(other))) return { ok:false, status:403, error:'Esta conta não está mais ativa.' };
      const problem = await allowed('message', user.id, other);
      if (problem) return { ok:false, status:403, error:problem };
    }
    return { ok:true };
  }
  async function noteDmMessage(channel, messageId, timestamp) {
    await db.prepare('UPDATE dm_threads SET last_message_id=?, last_message_at=? WHERE channel=?').run(messageId, timestamp, channel);
  }
  const typing = new Map();
  function typingIn(channel, userId) {
    const now = Date.now(), list = typing.get(channel);
    if (!list) return [];
    for (const [id, at] of list) if (now - at > TYPING_MS) list.delete(id);
    if (!list.size) typing.delete(channel);
    return [...list.keys()].filter(id => id !== userId);
  }

  // ----- Visão geral das Conexões (uma consulta periódica) -----
  app.get('/connections', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!enabled) return unavailable(reply);
    const me = request.user.id;
    const relations = await db.prepare('SELECT user_a,user_b,requested_by,status FROM friendships WHERE user_a=? OR user_b=?').all(me, me);
    const blocked = (await db.prepare('SELECT blocked_id FROM user_blocks WHERE blocker_id=?').all(me)).map(row => row.blocked_id);
    const threads = await db.prepare(`SELECT t.channel,t.user_a,t.user_b,t.last_message_at,m.id AS message_id,m.text,m.user_id AS author_id,m.deleted_at,m.timestamp,
        (SELECT COUNT(*) FROM messages x WHERE x.channel=t.channel AND x.id>COALESCE(r.last_read_id,0) AND x.deleted_at IS NULL AND x.user_id<>?) AS unread
      FROM dm_threads t LEFT JOIN dm_reads r ON r.channel=t.channel AND r.user_id=? LEFT JOIN messages m ON m.id=t.last_message_id
      WHERE t.user_a=? OR t.user_b=? ORDER BY t.last_message_at DESC LIMIT 60`).all(me, me, me, me);
    const people = [...new Set([...relations.flatMap(row => [row.user_a, row.user_b]), ...threads.flatMap(row => [row.user_a, row.user_b])])].filter(id => id !== me);
    const availability = new Map(people.length ? (await db.prepare(`SELECT user_id,availability FROM connection_settings WHERE user_id IN (${people.map(() => '?').join(',')})`).all(...people)).map(row => [row.user_id, row.availability]) : []);
    const other = row => row.user_a === me ? row.user_b : row.user_a;
    return {
      me:{ id:me, settings:await settingsOf(me) },
      friends:relations.filter(row => row.status === 'accepted').map(other),
      incoming:relations.filter(row => row.status === 'pending' && row.requested_by !== me).map(other),
      outgoing:relations.filter(row => row.status === 'pending' && row.requested_by === me).map(other),
      blocked,
      status:Object.fromEntries(people.map(id => [id, statusOf(id, availability.get(id))])),
      threads:threads.map(row => ({
        channel:row.channel, userId:other(row), unread:Number(row.unread) || 0, lastAt:Number(row.last_message_at),
        last:row.message_id ? { fromMe:row.author_id === me, deleted:Boolean(row.deleted_at), text:row.deleted_at ? '' : readText(row.text || '').text } : null,
      })),
    };
  });

  // ----- Amizades -----
  app.post('/friends', async (request, reply) => {
    if (!enabled) return unavailable(reply);
    const { username, userId } = request.body ?? {};
    let target = null;
    if (typeof userId === 'string') target = await activeUser(userId);
    else if (typeof username === 'string' && username.trim().length >= 2 && username.length <= 64) target = await db.prepare('SELECT id,username FROM users WHERE username_key=? AND active=1').get(key(username.replace(/^@/, '')));
    if (!target) return reply.code(404).send({ error:'Não encontramos ninguém com esse nome de usuário ou ID.' });
    const me = request.user.id, existing = await friendship(me, target.id);
    if (existing?.status === 'accepted') return { status:'friends', userId:target.id };
    // Se a outra pessoa já tinha pedido, enviar o pedido de volta aceita a amizade.
    if (existing && existing.requested_by !== me) {
      const [a, b] = pair(me, target.id);
      await db.prepare("UPDATE friendships SET status='accepted', accepted_at=? WHERE user_a=? AND user_b=?").run(Date.now(), a, b);
      return { status:'friends', userId:target.id };
    }
    if (existing) return { status:'outgoing', userId:target.id };
    const problem = await allowed('request', me, target.id);
    if (problem) return reply.code(403).send({ error:problem });
    const [a, b] = pair(me, target.id);
    await db.prepare("INSERT INTO friendships(user_a,user_b,requested_by,status,created_at) VALUES(?,?,?,'pending',?) ON CONFLICT(user_a,user_b) DO NOTHING").run(a, b, me, Date.now());
    return reply.code(201).send({ status:'outgoing', userId:target.id });
  });
  app.post('/friends/:id/accept', async (request, reply) => {
    if (!enabled) return unavailable(reply);
    const existing = UUID.test(request.params.id) ? await friendship(request.user.id, request.params.id) : null;
    if (!existing || existing.status !== 'pending' || existing.requested_by === request.user.id) return reply.code(404).send({ error:'Pedido de amizade não encontrado.' });
    const [a, b] = pair(request.user.id, request.params.id);
    await db.prepare("UPDATE friendships SET status='accepted', accepted_at=? WHERE user_a=? AND user_b=?").run(Date.now(), a, b);
    return { status:'friends' };
  });
  // Recusar, cancelar o pedido ou desfazer a amizade.
  app.delete('/friends/:id', async (request, reply) => {
    if (!enabled) return unavailable(reply);
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error:'Amizade não encontrada.' });
    const [a, b] = pair(request.user.id, request.params.id);
    const result = await db.prepare('DELETE FROM friendships WHERE user_a=? AND user_b=?').run(a, b);
    return result.changes ? { ok:true } : reply.code(404).send({ error:'Amizade não encontrada.' });
  });

  // ----- Bloqueio e denúncia -----
  app.post('/blocks/:id', async (request, reply) => {
    if (!enabled) return unavailable(reply);
    const target = await activeUser(request.params.id) ?? (UUID.test(request.params.id) ? await db.prepare('SELECT id FROM users WHERE id=?').get(request.params.id) : null);
    if (!target || target.id === request.user.id) return reply.code(404).send({ error:'Conta não encontrada.' });
    const [a, b] = pair(request.user.id, target.id);
    await db.transaction(async () => {
      await db.prepare('INSERT INTO user_blocks(blocker_id,blocked_id,created_at) VALUES(?,?,?) ON CONFLICT(blocker_id,blocked_id) DO NOTHING').run(request.user.id, target.id, Date.now());
      await db.prepare('DELETE FROM friendships WHERE user_a=? AND user_b=?').run(a, b);
    });
    for (const call of calls.values()) if (live(call) && [call.caller, call.callee].includes(request.user.id) && [call.caller, call.callee].includes(target.id)) finish(call, 'ended', request.user.id);
    return { ok:true };
  });
  app.delete('/blocks/:id', async (request, reply) => {
    if (!enabled) return unavailable(reply);
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error:'Bloqueio não encontrado.' });
    await db.prepare('DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?').run(request.user.id, request.params.id);
    return { ok:true };
  });
  // A denúncia guarda só o motivo escrito por quem denuncia; o conteúdo das conversas não é anexado.
  app.post('/reports', { config:{ rateLimit:{ max:10, timeWindow:'1 hour' } } }, async (request, reply) => {
    if (!enabled) return unavailable(reply);
    const { userId, reason } = request.body ?? {};
    const target = await activeUser(userId) ?? (typeof userId === 'string' && UUID.test(userId) ? await db.prepare('SELECT id,username FROM users WHERE id=?').get(userId) : null);
    if (!target || target.id === request.user.id) return reply.code(404).send({ error:'Conta não encontrada.' });
    if (typeof reason !== 'string' || reason.trim().length < 5 || reason.length > 500) return reply.code(400).send({ error:'Conte em poucas palavras o que aconteceu (de 5 a 500 caracteres).' });
    await db.prepare('INSERT INTO user_reports(id,reporter_id,reported_id,reason,created_at) VALUES(?,?,?,?,?)').run(randomUUID(), request.user.id, target.id, reason.trim(), Date.now());
    activity.record('user-report', { actor:request.user.username, channel:target.username });
    return reply.code(201).send({ ok:true });
  });
  app.get('/admin/reports', async (_request, reply) => {
    if (!enabled) return unavailable(reply);
    const rows = await db.prepare('SELECT r.id,r.reason,r.created_at,a.username AS reporter,b.username AS reported FROM user_reports r LEFT JOIN users a ON a.id=r.reporter_id LEFT JOIN users b ON b.id=r.reported_id ORDER BY r.created_at DESC LIMIT 100').all();
    return { reports:rows.map(row => ({ id:row.id, reason:row.reason, createdAt:Number(row.created_at), reporter:row.reporter, reported:row.reported })) };
  });

  // ----- Privacidade e status -----
  app.patch('/connections/settings', async (request, reply) => {
    if (!enabled) return unavailable(reply);
    const current = await settingsOf(request.user.id), next = { ...current };
    for (const [field, options] of Object.entries(CHOICES)) {
      const value = request.body?.[field];
      if (value === undefined) continue;
      if (!options.includes(value)) return reply.code(400).send({ error:'Opção de privacidade inválida.' });
      next[field] = value;
    }
    await db.prepare(`INSERT INTO connection_settings(user_id,friend_requests,direct_messages,calls,availability) VALUES(?,?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET friend_requests=excluded.friend_requests,direct_messages=excluded.direct_messages,calls=excluded.calls,availability=excluded.availability`)
      .run(request.user.id, next.friendRequests, next.directMessages, next.calls, next.availability);
    return { settings:next };
  });

  // ----- Conversas privadas -----
  app.post('/dm/open', async (request, reply) => {
    if (!enabled) return unavailable(reply);
    const target = await activeUser(request.body?.userId);
    if (!target || target.id === request.user.id) return reply.code(404).send({ error:'Conta não encontrada.' });
    const channel = dmChannel(request.user.id, target.id);
    if (!(await db.prepare('SELECT channel FROM dm_threads WHERE channel=?').get(channel))) {
      const problem = await allowed('message', request.user.id, target.id);
      if (problem) return reply.code(403).send({ error:problem });
      const [a, b] = pair(request.user.id, target.id), now = Date.now();
      await db.prepare('INSERT INTO dm_threads(channel,user_a,user_b,created_at,last_message_at) VALUES(?,?,?,?,?) ON CONFLICT(channel) DO NOTHING').run(channel, a, b, now, now);
    }
    return { channel, userId:target.id };
  });
  app.post('/dm/read', async (request, reply) => {
    const { channel, messageId } = request.body ?? {};
    if (!Number.isSafeInteger(messageId) || messageId < 0) return reply.code(400).send({ error:'Mensagem inválida.' });
    const access = await dmAccess(channel, request.user);
    if (!access.ok) return reply.code(access.status).send({ error:access.error });
    await db.prepare(`INSERT INTO dm_reads(user_id,channel,last_read_id) VALUES(?,?,?)
      ON CONFLICT(user_id,channel) DO UPDATE SET last_read_id=CASE WHEN excluded.last_read_id>dm_reads.last_read_id THEN excluded.last_read_id ELSE dm_reads.last_read_id END`).run(request.user.id, channel, messageId);
    return { ok:true };
  });
  app.post('/dm/typing', async (request, reply) => {
    const channel = request.body?.channel;
    const access = await dmAccess(channel, request.user, { write:true });
    if (!access.ok) return reply.code(access.status).send({ error:access.error });
    if (!typing.has(channel)) typing.set(channel, new Map());
    typing.get(channel).set(request.user.id, Date.now());
    return { ok:true };
  });

  // ----- Chamadas privadas (sinalização; mídia pelo LiveKit, com TURN do próprio LiveKit) -----
  // Ficam só na memória do servidor: nada é gravado e as salas têm nome aleatório.
  const calls = new Map();
  const live = call => call.state === 'ringing' || call.state === 'active';
  function finish(call, state, by) {
    if (!live(call)) return;
    call.state = state; call.endedAt = Date.now(); call.endedBy = by;
    if (roomService?.deleteRoom) roomService.deleteRoom(call.room).catch(() => {});
  }
  // Chamada atendida sem ninguém na sala por ~40 s (as duas pessoas fecharam o app sem desligar) é encerrada.
  // O LiveKit apaga salas vazias, então "sala não encontrada" também conta como vazia.
  async function checkEmpty(call) {
    if (!roomService?.listParticipants || call.state !== 'active' || Date.now() - (call.checkedAt ?? call.acceptedAt) < 20000) return;
    call.checkedAt = Date.now();
    let empty;
    try { empty = (await roomService.listParticipants(call.room)).length === 0; }
    catch (error) { empty = error?.status === 404 || /nots*found|does not exist/i.test(String(error?.message)); }
    call.emptyChecks = empty ? (call.emptyChecks ?? 0) + 1 : 0;
    if (call.emptyChecks >= 2) finish(call, 'ended', null);
  }
  function sweep() {
    const now = Date.now();
    for (const [id, call] of calls) {
      if (call.state === 'ringing' && now - call.createdAt > RING_MS) finish(call, 'missed', null);
      if (call.state === 'active' && now - call.acceptedAt > 12 * 3600000) finish(call, 'ended', null);
      if (call.state === 'active') void checkEmpty(call);
      if (!live(call) && now - call.endedAt > 60000) calls.delete(id);
    }
  }
  async function joinToken(call, user) {
    const token = new AccessToken(apiKey, apiSecret, { identity:user.id + ':' + randomUUID(), name:user.username, metadata:JSON.stringify({ userId:user.id, privateCall:true }), ttl:'1h' });
    token.addGrant({ roomJoin:true, room:call.room, canPublish:true, canSubscribe:true, canPublishData:false });
    return { token:await token.toJwt(), serverUrl };
  }
  const view = (call, me) => ({ id:call.id, state:call.state, video:call.video, peerId:call.caller === me ? call.callee : call.caller, direction:call.caller === me ? 'outgoing' : 'incoming', createdAt:call.createdAt, acceptedAt:call.acceptedAt ?? null, endedAt:call.endedAt ?? null, endedBy:call.endedBy ?? null });
  const mine = (call, me) => call.caller === me || call.callee === me;
  app.get('/calls', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!enabled) return { calls:[] };
    sweep();
    return { calls:[...calls.values()].filter(call => mine(call, request.user.id)).map(call => view(call, request.user.id)) };
  });
  app.post('/calls', { config:{ rateLimit:{ max:20, timeWindow:'1 minute' } } }, async (request, reply) => {
    if (!enabled) return unavailable(reply);
    sweep();
    const { userId, video = false } = request.body ?? {};
    const target = await activeUser(userId);
    if (!target || target.id === request.user.id || typeof video !== 'boolean') return reply.code(404).send({ error:'Conta não encontrada.' });
    const problem = await allowed('call', request.user.id, target.id);
    if (problem) return reply.code(403).send({ error:problem });
    for (const call of calls.values()) if (live(call) && mine(call, request.user.id)) finish(call, call.state === 'ringing' && call.caller === request.user.id ? 'canceled' : 'ended', request.user.id);
    if ([...calls.values()].some(call => live(call) && mine(call, target.id))) return reply.code(409).send({ error:'Esta pessoa já está em outra chamada.' });
    const call = { id:randomUUID(), room:'dm-' + randomUUID(), caller:request.user.id, callee:target.id, video, state:'ringing', createdAt:Date.now() };
    calls.set(call.id, call);
    return reply.code(201).send({ call:view(call, request.user.id), ...(await joinToken(call, request.user)) });
  });
  const ownCall = (request, reply) => {
    sweep();
    const call = calls.get(request.params.id);
    if (!call || !mine(call, request.user.id)) { reply.code(404).send({ error:'Chamada não encontrada.' }); return null; }
    return call;
  };
  app.post('/calls/:id/accept', async (request, reply) => {
    const call = ownCall(request, reply); if (!call) return reply;
    if (call.callee !== request.user.id || call.state !== 'ringing') return reply.code(409).send({ error:'Esta chamada não está mais tocando.' });
    for (const other of calls.values()) if (other !== call && live(other) && mine(other, request.user.id)) finish(other, 'ended', request.user.id);
    call.state = 'active'; call.acceptedAt = Date.now();
    return { call:view(call, request.user.id), ...(await joinToken(call, request.user)) };
  });
  // Volta para a chamada depois de recarregar a página ou cair a conexão.
  app.post('/calls/:id/join', async (request, reply) => {
    const call = ownCall(request, reply); if (!call) return reply;
    if (!live(call) || (call.state === 'ringing' && call.callee === request.user.id)) return reply.code(409).send({ error:'Esta chamada já terminou.' });
    return { call:view(call, request.user.id), ...(await joinToken(call, request.user)) };
  });
  app.post('/calls/:id/decline', async (request, reply) => {
    const call = ownCall(request, reply); if (!call) return reply;
    if (call.state === 'ringing') finish(call, call.callee === request.user.id ? 'declined' : 'canceled', request.user.id);
    return { call:view(call, request.user.id) };
  });
  app.post('/calls/:id/end', async (request, reply) => {
    const call = ownCall(request, reply); if (!call) return reply;
    finish(call, call.state === 'ringing' ? (call.caller === request.user.id ? 'canceled' : 'declined') : 'ended', request.user.id);
    return { call:view(call, request.user.id) };
  });

  return { enabled, dmAccess, noteDmMessage, typingIn, isDm };
}
