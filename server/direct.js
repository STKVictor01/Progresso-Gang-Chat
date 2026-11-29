import { AccessToken } from 'livekit-server-sdk';
import { createHash, randomUUID } from 'node:crypto';
// GIFs são guardados como [[giphy:id]]; nas prévias aparecem como "GIF".
const preview = text => /^\[\[giphy:[A-Za-z0-9]{1,64}\]\]$/.test(text) ? 'GIF' : text;

// Conexões: amizades, mensagens diretas, chamadas privadas e eventos em tempo real.
// As conversas privadas usam o canal "dm:<id>" na tabela de mensagens e só são acessíveis aos dois membros.
// Nenhuma rota daqui concede acesso por ser administrador da comunidade.

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const USER_ID = /^[\w-]{1,64}$/;
const key = value => value.normalize('NFKC').trim().toLocaleLowerCase('pt-BR');
const digest = value => createHash('sha256').update(value).digest('hex');
const pair = (a, b) => a < b ? [a, b] : [b, a];
const STATUSES = ['online', 'away', 'busy', 'invisible'];
const CHOICES = { friendRequests: ['everyone', 'nobody'], messages: ['everyone', 'friends'], calls: ['everyone', 'friends', 'nobody'] };
const DEFAULTS = { friend_requests: 'everyone', messages: 'everyone', calls: 'friends', status: 'online' };
const REPORT_REASONS = ['spam', 'assedio', 'conteudo', 'outro'];
const ONLINE_WINDOW = 45000;
const FIELDS = 'id,name,text,timestamp,channel,user_id,reply_to_id,edited_at';
const DISABLED = 'As conexões privadas ainda não foram ativadas neste servidor. Peça ao responsável para aplicar a atualização do banco.';

export async function installDirect(app, db, { serializeMessages, messageMedia, storeText = text => text, readText = text => ({ text }), roomService, apiKey, apiSecret, serverUrl, online, recordEvent = () => {}, ringTimeoutMs = 45000, emptyCallTimeoutMs = 60000, sweepIntervalMs = 15000 }) {
  let enabled = true;
  if (db.kind === 'sqlite') {
    await db.exec(`CREATE TABLE IF NOT EXISTS friendships (user_a TEXT NOT NULL REFERENCES users(id), user_b TEXT NOT NULL REFERENCES users(id), requester_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','accepted')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(user_a,user_b), CHECK(user_a<user_b));
      CREATE INDEX IF NOT EXISTS friendships_user_b ON friendships(user_b);
      CREATE TABLE IF NOT EXISTS user_blocks (blocker_id TEXT NOT NULL REFERENCES users(id), blocked_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, PRIMARY KEY(blocker_id,blocked_id));
      CREATE INDEX IF NOT EXISTS user_blocks_blocked ON user_blocks(blocked_id);
      CREATE TABLE IF NOT EXISTS user_privacy (user_id TEXT PRIMARY KEY REFERENCES users(id), friend_requests TEXT NOT NULL DEFAULT 'everyone', messages TEXT NOT NULL DEFAULT 'everyone', calls TEXT NOT NULL DEFAULT 'friends', status TEXT NOT NULL DEFAULT 'online');
      CREATE TABLE IF NOT EXISTS dm_conversations (id TEXT PRIMARY KEY, user_a TEXT NOT NULL REFERENCES users(id), user_b TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, last_message_at INTEGER, UNIQUE(user_a,user_b), CHECK(user_a<user_b));
      CREATE TABLE IF NOT EXISTS dm_members (conversation_id TEXT NOT NULL REFERENCES dm_conversations(id), user_id TEXT NOT NULL REFERENCES users(id), last_read_id INTEGER NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(conversation_id,user_id));
      CREATE INDEX IF NOT EXISTS dm_members_user ON dm_members(user_id);
      CREATE TABLE IF NOT EXISTS user_reports (id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL REFERENCES users(id), target_id TEXT NOT NULL REFERENCES users(id), reason TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', message_text TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER);`);
    if (!(await db.prepare('PRAGMA table_info(messages)').all()).some(column => column.name === 'edited_at')) await db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
  } else {
    // O PostgreSQL recebe o esquema por migração revisada. Sem ela, o restante do chat continua funcionando.
    try {
      for (const sql of ['SELECT 1 FROM friendships LIMIT 1', 'SELECT 1 FROM user_blocks LIMIT 1', 'SELECT 1 FROM user_privacy LIMIT 1', 'SELECT 1 FROM dm_members LIMIT 1', 'SELECT 1 FROM dm_conversations LIMIT 1', 'SELECT 1 FROM user_reports LIMIT 1', 'SELECT edited_at FROM messages LIMIT 1']) await db.prepare(sql).all();
    } catch { enabled = false; app.log.warn('Conexões privadas desativadas: aplique a migração private_connections.'); }
  }

  const privacy = new Map();
  if (enabled) for (const row of await db.prepare('SELECT * FROM user_privacy').all()) privacy.set(row.user_id, row);
  const settingsOf = id => ({ ...DEFAULTS, ...privacy.get(id) });
  const idle = new Map();
  const streams = new Map();
  const calls = new Map();
  const fail = (reply, code, error) => reply.code(code).send({ error });
  const guard = { preHandler: async (_request, reply) => { if (!enabled) return fail(reply, 503, DISABLED); } };

  // --- Tempo real (Server-Sent Events) ---
  function emit(userId, type, data = {}) {
    const chunk = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of streams.get(userId) || []) client.write(chunk);
  }
  function presenceOf(id) {
    const settings = settingsOf(id);
    const connected = (streams.get(id)?.size > 0) || (Date.now() - (online.get(id) || 0) < ONLINE_WINDOW);
    if (!connected || settings.status === 'invisible') return 'offline';
    if (settings.status === 'busy') return 'busy';
    if (settings.status === 'away' || idle.get(id)) return 'away';
    return 'online';
  }
  async function friendsOf(id) {
    return (await db.prepare("SELECT user_a,user_b FROM friendships WHERE status='accepted' AND (user_a=? OR user_b=?)").all(id, id)).map(row => row.user_a === id ? row.user_b : row.user_a);
  }
  async function announcePresence(id) {
    if (!enabled) return;
    try { const status = presenceOf(id); for (const friend of await friendsOf(id)) emit(friend, 'presence', { userId: id, status }); } catch { /* Presença é melhor esforço. */ }
  }

  // --- Consultas auxiliares ---
  async function profiles(ids) {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows = await db.prepare(`SELECT u.id,u.username,u.active,p.description,p.avatar_id FROM users u LEFT JOIN profiles p ON p.user_id=u.id WHERE u.id IN (${unique.map(() => '?').join(',')})`).all(...unique);
    return new Map(rows.map(row => [row.id, row]));
  }
  const publicProfile = (row, status = null) => ({ id: row.id, name: row.username, description: row.description || '', avatarUrl: row.avatar_id ? '/api/media/' + row.avatar_id : null, status });
  async function activeUser(id) {
    if (typeof id !== 'string' || !USER_ID.test(id)) return null;
    return db.prepare('SELECT id,username FROM users WHERE id=? AND active=1').get(id);
  }
  async function relation(me, other) {
    const [a, b] = pair(me, other);
    const friendship = await db.prepare('SELECT requester_id,status FROM friendships WHERE user_a=? AND user_b=?').get(a, b);
    const blocks = await db.prepare('SELECT blocker_id FROM user_blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)').all(me, other, other, me);
    return {
      friend: !friendship ? 'none' : friendship.status === 'accepted' ? 'friends' : friendship.requester_id === me ? 'outgoing' : 'incoming',
      blockedByMe: blocks.some(row => row.blocker_id === me),
      blockedMe: blocks.some(row => row.blocker_id === other),
    };
  }
  const permits = (rel, setting) => !rel.blockedByMe && !rel.blockedMe && (setting === 'everyone' || (setting === 'friends' && rel.friend === 'friends'));
  async function conversationFor(user, id) {
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    const row = await db.prepare('SELECT c.id,c.user_a,c.user_b,m.muted,m.last_read_id FROM dm_conversations c JOIN dm_members m ON m.conversation_id=c.id WHERE c.id=? AND m.user_id=?').get(id, user.id);
    return row ? { ...row, channel: 'dm:' + row.id, peerId: row.user_a === user.id ? row.user_b : row.user_a } : null;
  }
  async function canMessage(user, conversation) {
    if (!(await activeUser(conversation.peerId))) return false;
    return permits(await relation(user.id, conversation.peerId), settingsOf(conversation.peerId).messages);
  }
  async function openConversation(me, other) {
    const [a, b] = pair(me, other);
    const find = () => db.prepare('SELECT id FROM dm_conversations WHERE user_a=? AND user_b=?').get(a, b);
    const existing = await find();
    if (existing) return existing.id;
    return db.transaction(async () => {
      await db.lock('dm-open:' + a + ':' + b);
      const raced = await find();
      if (raced) return raced.id;
      const id = randomUUID();
      await db.prepare('INSERT INTO dm_conversations(id,user_a,user_b,created_at) VALUES(?,?,?,?)').run(id, a, b, Date.now());
      await db.prepare('INSERT INTO dm_members(conversation_id,user_id) VALUES(?,?),(?,?)').run(id, a, id, b);
      return id;
    });
  }
  const shape = (messages, user) => messages.map(message => ({ ...message, canDelete: message.user_id === user.id, canEdit: message.user_id === user.id }));
  async function conversationSummary(user, row, peers) {
    const channel = 'dm:' + row.id, peerId = row.user_a === user.id ? row.user_b : row.user_a;
    const last = await db.prepare('SELECT id,text,user_id,timestamp FROM messages WHERE channel=? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1').get(channel);
    const unread = Number((await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel=? AND id>? AND deleted_at IS NULL AND (user_id IS NULL OR user_id<>?)').get(channel, row.last_read_id, user.id)).n);
    const peer = peers.get(peerId);
    const rel = await relation(user.id, peerId);
    return {
      id: row.id,
      user: peer ? publicProfile(peer, rel.friend === 'friends' ? presenceOf(peerId) : null) : { id: peerId, name: 'Conta removida', description: '', avatarUrl: null, status: null },
      lastMessage: last ? { id: last.id, text: preview(readText(last.text).text).slice(0, 120), mine: last.user_id === user.id, timestamp: last.timestamp, attachment: !last.text } : null,
      unread, muted: Boolean(row.muted),
      canMessage: Boolean(peer?.active) && permits(rel, settingsOf(peerId).messages),
      canCall: Boolean(peer?.active) && permits(rel, settingsOf(peerId).calls),
    };
  }

  // --- Chamadas ---
  const callOf = userId => [...calls.values()].find(call => call.callerId === userId || call.calleeId === userId);
  async function publicCall(call, viewer) {
    const peerId = call.callerId === viewer ? call.calleeId : call.callerId;
    const peer = (await profiles([peerId])).get(peerId);
    return { id: call.id, conversationId: call.conversationId, video: call.video, state: call.state, direction: call.callerId === viewer ? 'outgoing' : 'incoming', peer: peer ? publicProfile(peer) : null, createdAt: call.createdAt, startedAt: call.answeredAt || null, serverNow: Date.now() };
  }
  async function announceCall(call) {
    for (const id of [call.callerId, call.calleeId]) emit(id, 'call', { call: await publicCall(call, id) });
  }
  function endCall(call, reason) {
    if (!calls.has(call.id)) return;
    calls.delete(call.id);
    clearTimeout(call.ringTimer);
    const duration = call.answeredAt ? Date.now() - call.answeredAt : 0;
    for (const id of [call.callerId, call.calleeId]) emit(id, 'call-ended', { id: call.id, conversationId: call.conversationId, reason, duration });
    Promise.resolve(roomService.deleteRoom?.(call.room)).catch(() => {});
  }
  async function callToken(user, call) {
    const token = new AccessToken(apiKey, apiSecret, { identity: user.id + ':' + randomUUID(), name: user.username, metadata: JSON.stringify({ userId: user.id, private: true }), ttl: '10m' });
    token.addGrant({ roomJoin: true, room: call.room, canPublish: true, canSubscribe: true, canPublishData: false });
    return { token: await token.toJwt(), serverUrl };
  }
  const sweep = setInterval(async () => {
    for (const call of calls.values()) {
      if (call.state !== 'active' || !roomService.listParticipants) continue;
      try {
        const people = await roomService.listParticipants(call.room);
        if (people.length) { call.emptySince = undefined; continue; }
        call.emptySince ??= Date.now();
        if (Date.now() - call.emptySince >= emptyCallTimeoutMs) endCall(call, 'ended');
      } catch { /* Uma falha de consulta não encerra a chamada. */ }
    }
  }, sweepIntervalMs);
  sweep.unref();
  app.addHook('preClose', async () => {
    clearInterval(sweep);
    for (const call of calls.values()) clearTimeout(call.ringTimer);
    for (const set of streams.values()) for (const client of set) client.close();
  });

  // --- Eventos ---
  app.get('/events', async (request, reply) => {
    if (!enabled) return fail(reply, 503, DISABLED);
    const userId = request.user.id;
    const set = streams.get(userId) ?? new Set();
    if (set.size >= 8) return fail(reply, 429, 'Muitas abas abertas. Feche alguma e tente novamente.');
    const tokenHash = digest(String(request.cookies.pg_session || ''));
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
    let closed = false, ticks = 0;
    const client = {
      write: chunk => { if (!closed) try { raw.write(chunk); } catch { /* Conexão encerrada. */ } },
      close: () => {
        if (closed) return;
        closed = true; clearInterval(timer); set.delete(client);
        if (!set.size) { streams.delete(userId); void announcePresence(userId); }
        try { raw.end(); } catch { /* Já encerrada. */ }
      },
    };
    const timer = setInterval(async () => {
      client.write(': ping\n\n');
      // Revalida a sessão periodicamente: troca de senha, saída ou desativação encerram o canal.
      if (++ticks % 3 === 0) {
        try { if (!(await db.prepare('SELECT 1 AS ok FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.active=1').get(tokenHash, Date.now()))) client.close(); }
        catch { /* Banco indisponível momentaneamente. */ }
      }
    }, 20000);
    timer.unref();
    set.add(client); streams.set(userId, set);
    request.raw.on('close', client.close);
    client.write('retry: 4000\n\n');
    client.write('event: ready\ndata: {}\n\n');
    if (set.size === 1) void announcePresence(userId);
  });

  // --- Visão geral ---
  app.get('/connections', guard, async request => {
    const me = request.user.id;
    const friendships = await db.prepare('SELECT * FROM friendships WHERE user_a=? OR user_b=?').all(me, me);
    const blocks = await db.prepare('SELECT blocked_id,created_at FROM user_blocks WHERE blocker_id=?').all(me);
    const conversations = await db.prepare('SELECT c.id,c.user_a,c.user_b,c.last_message_at,m.last_read_id,m.muted FROM dm_conversations c JOIN dm_members m ON m.conversation_id=c.id AND m.user_id=? WHERE c.last_message_at IS NOT NULL ORDER BY c.last_message_at DESC LIMIT 100').all(me);
    const peerOf = row => row.user_a === me ? row.user_b : row.user_a;
    const people = await profiles([...friendships.map(peerOf), ...blocks.map(row => row.blocked_id), ...conversations.map(peerOf)]);
    const listed = (row, status) => { const person = people.get(peerOf(row)); return person?.active ? { user: publicProfile(person, status ? presenceOf(person.id) : null), since: row.updated_at } : null; };
    const call = callOf(me);
    const settings = settingsOf(me);
    return {
      enabled: true,
      me: { status: settings.status, privacy: { friendRequests: settings.friend_requests, messages: settings.messages, calls: settings.calls } },
      friends: friendships.filter(row => row.status === 'accepted').map(row => listed(row, true)).filter(Boolean),
      incoming: friendships.filter(row => row.status === 'pending' && row.requester_id !== me).map(row => listed(row, false)).filter(Boolean),
      outgoing: friendships.filter(row => row.status === 'pending' && row.requester_id === me).map(row => listed(row, false)).filter(Boolean),
      blocked: blocks.map(row => people.get(row.blocked_id)).filter(Boolean).map(person => publicProfile(person)),
      conversations: await Promise.all(conversations.map(row => conversationSummary(request.user, row, people))),
      call: call ? await publicCall(call, me) : null,
    };
  });
  app.patch('/connections/settings', guard, async (request, reply) => {
    const { status, friendRequests, messages, calls: callSetting } = request.body ?? {};
    const current = settingsOf(request.user.id);
    if ((status !== undefined && !STATUSES.includes(status)) || (friendRequests !== undefined && !CHOICES.friendRequests.includes(friendRequests)) || (messages !== undefined && !CHOICES.messages.includes(messages)) || (callSetting !== undefined && !CHOICES.calls.includes(callSetting))) return fail(reply, 400, 'Configuração inválida.');
    const next = { user_id: request.user.id, friend_requests: friendRequests ?? current.friend_requests, messages: messages ?? current.messages, calls: callSetting ?? current.calls, status: status ?? current.status };
    await db.prepare('INSERT INTO user_privacy(user_id,friend_requests,messages,calls,status) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET friend_requests=excluded.friend_requests,messages=excluded.messages,calls=excluded.calls,status=excluded.status').run(next.user_id, next.friend_requests, next.messages, next.calls, next.status);
    privacy.set(request.user.id, next);
    if (status !== undefined && status !== current.status) void announcePresence(request.user.id);
    emit(request.user.id, 'connections');
    return { ok: true };
  });

  // --- Amizades ---
  async function changed(...ids) { for (const id of ids) emit(id, 'connections'); }
  app.post('/friends/requests', { ...guard, config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const { username, userId } = request.body ?? {};
    let target;
    if (typeof userId === 'string') target = await activeUser(userId);
    else if (typeof username === 'string' && username.trim().length >= 2 && username.length <= 64) target = await db.prepare('SELECT id,username FROM users WHERE (username_key=? OR id=?) AND active=1').get(key(username), username.trim());
    else return fail(reply, 400, 'Informe o nome de usuário ou o identificador.');
    if (!target) return fail(reply, 404, 'Não encontramos ninguém com esse nome ou identificador.');
    const me = request.user.id;
    if (target.id === me) return fail(reply, 400, 'Você não pode adicionar a si mesmo.');
    const rel = await relation(me, target.id);
    if (rel.friend === 'friends') return fail(reply, 409, 'Vocês já são amigos.');
    if (rel.friend === 'outgoing') return fail(reply, 409, 'A solicitação já foi enviada.');
    if (rel.blockedByMe) return fail(reply, 403, 'Desbloqueie esta pessoa antes de enviar uma solicitação.');
    const [a, b] = pair(me, target.id), now = Date.now();
    if (rel.friend === 'incoming') {
      await db.prepare("UPDATE friendships SET status='accepted',updated_at=? WHERE user_a=? AND user_b=? AND status='pending'").run(now, a, b);
      await changed(me, target.id); void announcePresence(me); void announcePresence(target.id);
      return { status: 'friends' };
    }
    if (rel.blockedMe || settingsOf(target.id).friend_requests !== 'everyone') return fail(reply, 403, 'Esta pessoa não está recebendo solicitações de amizade.');
    try { await db.prepare("INSERT INTO friendships(user_a,user_b,requester_id,status,created_at,updated_at) VALUES(?,?,?,'pending',?,?)").run(a, b, me, now, now); }
    catch (error) { if (error.code === '23505' || [19, 1555, 2067].includes(error.errcode)) return fail(reply, 409, 'Já existe uma solicitação entre vocês.'); throw error; }
    emit(target.id, 'friend-request', { from: { id: me, name: request.user.username } });
    await changed(me, target.id);
    return reply.code(201).send({ status: 'outgoing' });
  });
  app.post('/friends/requests/:userId/accept', guard, async (request, reply) => {
    const other = request.params.userId, me = request.user.id;
    if (!USER_ID.test(other)) return fail(reply, 404, 'Solicitação não encontrada.');
    const [a, b] = pair(me, other);
    const result = await db.prepare("UPDATE friendships SET status='accepted',updated_at=? WHERE user_a=? AND user_b=? AND status='pending' AND requester_id=?").run(Date.now(), a, b, other);
    if (!result.changes) return fail(reply, 404, 'Solicitação não encontrada.');
    await changed(me, other); void announcePresence(me); void announcePresence(other);
    return { ok: true };
  });
  app.delete('/friends/requests/:userId', guard, async (request, reply) => {
    const other = request.params.userId, me = request.user.id;
    if (!USER_ID.test(other)) return fail(reply, 404, 'Solicitação não encontrada.');
    const [a, b] = pair(me, other);
    const result = await db.prepare("DELETE FROM friendships WHERE user_a=? AND user_b=? AND status='pending'").run(a, b);
    if (!result.changes) return fail(reply, 404, 'Solicitação não encontrada.');
    await changed(me, other);
    return { ok: true };
  });
  app.delete('/friends/:userId', guard, async (request, reply) => {
    const other = request.params.userId, me = request.user.id;
    if (!USER_ID.test(other)) return fail(reply, 404, 'Amizade não encontrada.');
    const [a, b] = pair(me, other);
    const result = await db.prepare("DELETE FROM friendships WHERE user_a=? AND user_b=? AND status='accepted'").run(a, b);
    if (!result.changes) return fail(reply, 404, 'Amizade não encontrada.');
    await changed(me, other);
    return { ok: true };
  });
  app.post('/blocks/:userId', guard, async (request, reply) => {
    const me = request.user.id, target = await activeUser(request.params.userId);
    if (!target) return fail(reply, 404, 'Conta não encontrada.');
    if (target.id === me) return fail(reply, 400, 'Você não pode bloquear a si mesmo.');
    const [a, b] = pair(me, target.id);
    await db.transaction(async () => {
      await db.prepare('DELETE FROM friendships WHERE user_a=? AND user_b=?').run(a, b);
      await db.prepare('INSERT INTO user_blocks(blocker_id,blocked_id,created_at) VALUES(?,?,?) ON CONFLICT(blocker_id,blocked_id) DO NOTHING').run(me, target.id, Date.now());
    });
    const call = callOf(me);
    if (call && (call.callerId === target.id || call.calleeId === target.id)) endCall(call, 'ended');
    await changed(me, target.id);
    return { ok: true };
  });
  app.delete('/blocks/:userId', guard, async (request, reply) => {
    const other = request.params.userId;
    if (!USER_ID.test(other)) return fail(reply, 404, 'Bloqueio não encontrado.');
    const result = await db.prepare('DELETE FROM user_blocks WHERE blocker_id=? AND blocked_id=?').run(request.user.id, other);
    if (!result.changes) return fail(reply, 404, 'Bloqueio não encontrado.');
    await changed(request.user.id, other);
    return { ok: true };
  });
  app.get('/relations/:userId', guard, async (request, reply) => {
    const me = request.user.id, other = await activeUser(request.params.userId);
    if (!other || other.id === me) return fail(reply, 404, 'Conta não encontrada.');
    const rel = await relation(me, other.id);
    const [a, b] = pair(me, other.id);
    const conversation = await db.prepare('SELECT id FROM dm_conversations WHERE user_a=? AND user_b=?').get(a, b);
    return { friend: rel.friend, blocked: rel.blockedByMe, canRequest: !rel.blockedByMe && !rel.blockedMe && rel.friend === 'none' && settingsOf(other.id).friend_requests === 'everyone', canMessage: Boolean(conversation) || permits(rel, settingsOf(other.id).messages), status: rel.friend === 'friends' ? presenceOf(other.id) : null };
  });
  app.post('/reports', { ...guard, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (request, reply) => {
    const { userId, reason, details = '', messageId = null } = request.body ?? {};
    const target = await activeUser(userId);
    if (!target || target.id === request.user.id || !REPORT_REASONS.includes(reason) || typeof details !== 'string' || details.length > 500 || (messageId !== null && !Number.isSafeInteger(messageId))) return fail(reply, 400, 'Confira os dados da denúncia.');
    let messageText = null;
    if (messageId !== null) {
      const message = await db.prepare('SELECT channel,user_id,text FROM messages WHERE id=? AND deleted_at IS NULL').get(messageId);
      // Só quem participa da conversa pode anexar a mensagem; o conteúdo é enviado por decisão de quem denuncia.
      if (!message || message.user_id !== target.id || !message.channel.startsWith('dm:') || !(await conversationFor(request.user, message.channel.slice(3)))) return fail(reply, 400, 'A mensagem indicada não pode ser anexada a esta denúncia.');
      messageText = readText(message.text).text.slice(0, 2000);
    }
    await db.prepare('INSERT INTO user_reports(id,reporter_id,target_id,reason,details,message_text,created_at) VALUES(?,?,?,?,?,?,?)').run(randomUUID(), request.user.id, target.id, reason, details.trim(), messageText, Date.now());
    recordEvent('report-create', { actor: request.user.username });
    return reply.code(201).send({ ok: true });
  });
  app.get('/admin/reports', guard, async () => {
    const rows = await db.prepare('SELECT * FROM user_reports ORDER BY created_at DESC LIMIT 100').all();
    const people = await profiles(rows.flatMap(row => [row.reporter_id, row.target_id]));
    return { reports: rows.map(row => ({ id: row.id, reporter: people.get(row.reporter_id)?.username || 'Conta removida', target: people.get(row.target_id)?.username || 'Conta removida', reason: row.reason, details: row.details, messageText: row.message_text, createdAt: row.created_at, resolved: Boolean(row.resolved_at) })) };
  });
  app.patch('/admin/reports/:id', guard, async (request, reply) => {
    if (!UUID.test(request.params.id) || typeof request.body?.resolved !== 'boolean') return fail(reply, 400, 'Denúncia inválida.');
    const result = await db.prepare('UPDATE user_reports SET resolved_at=? WHERE id=?').run(request.body.resolved ? Date.now() : null, request.params.id);
    return result.changes ? { ok: true } : fail(reply, 404, 'Denúncia não encontrada.');
  });

  // --- Mensagens diretas ---
  app.post('/dm/conversations', guard, async (request, reply) => {
    const me = request.user, target = await activeUser(request.body?.userId);
    if (!target || target.id === me.id) return fail(reply, 404, 'Conta não encontrada.');
    const [a, b] = pair(me.id, target.id);
    const existing = await db.prepare('SELECT id FROM dm_conversations WHERE user_a=? AND user_b=?').get(a, b);
    if (!existing && !permits(await relation(me.id, target.id), settingsOf(target.id).messages)) return fail(reply, 403, 'Esta pessoa só recebe mensagens de amigos.');
    const id = existing?.id ?? await openConversation(me.id, target.id);
    const row = await db.prepare('SELECT c.id,c.user_a,c.user_b,c.last_message_at,m.last_read_id,m.muted FROM dm_conversations c JOIN dm_members m ON m.conversation_id=c.id AND m.user_id=? WHERE c.id=?').get(me.id, id);
    return { conversation: await conversationSummary(me, row, await profiles([target.id])) };
  });
  app.get('/dm/conversations/:id', guard, async (request, reply) => {
    const conversation = await conversationFor(request.user, request.params.id);
    if (!conversation) return fail(reply, 404, 'Conversa não encontrada.');
    const row = await db.prepare('SELECT c.id,c.user_a,c.user_b,c.last_message_at,m.last_read_id,m.muted FROM dm_conversations c JOIN dm_members m ON m.conversation_id=c.id AND m.user_id=? WHERE c.id=?').get(request.user.id, conversation.id);
    return { conversation: await conversationSummary(request.user, row, await profiles([conversation.peerId])) };
  });
  app.patch('/dm/conversations/:id', guard, async (request, reply) => {
    const conversation = await conversationFor(request.user, request.params.id);
    if (!conversation) return fail(reply, 404, 'Conversa não encontrada.');
    if (typeof request.body?.muted !== 'boolean') return fail(reply, 400, 'Configuração inválida.');
    await db.prepare('UPDATE dm_members SET muted=? WHERE conversation_id=? AND user_id=?').run(Number(request.body.muted), conversation.id, request.user.id);
    emit(request.user.id, 'connections');
    return { ok: true };
  });
  app.get('/dm/conversations/:id/messages', guard, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const conversation = await conversationFor(request.user, request.params.id);
    if (!conversation) return fail(reply, 404, 'Conversa não encontrada.');
    const { before, since } = request.query, channel = conversation.channel;
    const eventCursor = (await db.prepare('SELECT COALESCE(MAX(seq),0) AS cursor FROM message_events WHERE channel=?').get(channel)).cursor;
    if (since !== undefined) {
      if (!/^\d+$/.test(since) || !Number.isSafeInteger(Number(since))) return fail(reply, 400, 'Página inválida.');
      const events = await db.prepare('SELECT * FROM message_events WHERE channel=? AND seq>? ORDER BY seq LIMIT 200').all(channel, Number(since));
      const ids = [...new Set(events.filter(event => event.kind !== 'deleted').map(event => event.message_id))];
      const rows = ids.length ? await db.prepare(`SELECT ${FIELDS} FROM messages WHERE id IN (${ids.map(() => '?').join(',')}) AND channel=? AND deleted_at IS NULL ORDER BY id`).all(...ids, channel) : [];
      return { messages: shape(await serializeMessages(rows, request.user), request.user), deletedIds: events.filter(event => event.kind === 'deleted').map(event => event.message_id), cursor: events.length ? events.at(-1).seq : eventCursor };
    }
    if (before !== undefined && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)))) return fail(reply, 400, 'Página inválida.');
    const rows = before === undefined
      ? await db.prepare(`SELECT ${FIELDS} FROM messages WHERE channel=? AND deleted_at IS NULL ORDER BY id DESC LIMIT 51`).all(channel)
      : await db.prepare(`SELECT ${FIELDS} FROM messages WHERE channel=? AND id<? AND deleted_at IS NULL ORDER BY id DESC LIMIT 51`).all(channel, Number(before));
    return { messages: shape(await serializeMessages(rows.slice(0, 50).reverse(), request.user), request.user), hasMore: rows.length > 50, cursor: eventCursor, peerLastRead: Number((await db.prepare('SELECT last_read_id FROM dm_members WHERE conversation_id=? AND user_id=?').get(conversation.id, conversation.peerId))?.last_read_id || 0) };
  });
  app.post('/dm/conversations/:id/messages', { ...guard, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const conversation = await conversationFor(request.user, request.params.id);
    if (!conversation) return fail(reply, 404, 'Conversa não encontrada.');
    const { text = '', clientId, attachmentIds = [], replyTo = null } = request.body ?? {};
    if ((replyTo !== null && (!Number.isSafeInteger(replyTo) || replyTo <= 0)) || typeof text !== 'string' || text.trim().length > 2000 || typeof clientId !== 'string' || !UUID.test(clientId) || !Array.isArray(attachmentIds) || attachmentIds.length > 4 || new Set(attachmentIds).size !== attachmentIds.length || attachmentIds.some(id => typeof id !== 'string' || !UUID.test(id)) || (!text.trim() && !attachmentIds.length)) return fail(reply, 400, 'Escreva uma mensagem ou anexe até quatro arquivos.');
    const channel = conversation.channel, body = text.trim();
    const findPrevious = () => db.prepare(`SELECT ${FIELDS},deleted_at FROM messages WHERE client_id=?`).get(clientId);
    async function retry(previous) {
      const previousIds = (await messageMedia.all(previous.id)).map(media => media.id);
      if (previous.user_id !== request.user.id || previous.deleted_at || previous.channel !== channel || readText(previous.text).text !== body || (previous.reply_to_id ?? null) !== replyTo || JSON.stringify(previousIds) !== JSON.stringify(attachmentIds)) return fail(reply, 409, 'Identificador de mensagem já utilizado.');
      const { deleted_at, ...message } = previous;
      return shape(await serializeMessages([message], request.user), request.user)[0];
    }
    const previous = await findPrevious();
    if (previous) return retry(previous);
    if (!(await canMessage(request.user, conversation))) return fail(reply, 403, 'Não é possível enviar mensagens para esta pessoa.');
    if (replyTo !== null && !(await db.prepare('SELECT id FROM messages WHERE id=? AND channel=? AND deleted_at IS NULL').get(replyTo, channel))) return fail(reply, 400, 'A mensagem respondida não está disponível nesta conversa.');
    for (const id of attachmentIds) {
      if (!(await db.prepare('SELECT id FROM attachments WHERE id=? AND owner_id=?').get(id, request.user.id))) return fail(reply, 400, 'Um dos anexos não foi enviado por você. Tente novamente.');
      if (await db.prepare('SELECT user_id FROM profiles WHERE avatar_id=?').get(id)) return fail(reply, 409, 'Escolha outra imagem para a mensagem.');
      if (await db.prepare('SELECT message_id FROM message_attachments WHERE attachment_id=?').get(id)) return fail(reply, 409, 'Um dos anexos já foi publicado. Selecione o arquivo novamente.');
    }
    const timestamp = Date.now(); let messageId;
    try {
      await db.transaction(async () => {
        const result = await db.prepare('INSERT INTO messages(client_id,name,text,timestamp,channel,user_id,reply_to_id) VALUES(?,?,?,?,?,?,?)').run(clientId, request.user.username, storeText(body, false), timestamp, channel, request.user.id, replyTo);
        messageId = Number(result.lastInsertRowid);
        await db.prepare("INSERT INTO message_events(message_id,channel,kind) VALUES(?,?,'created')").run(messageId, channel);
        for (const [index, id] of attachmentIds.entries()) await db.prepare('INSERT INTO message_attachments(message_id,attachment_id,position) VALUES(?,?,?)').run(messageId, id, index);
        await db.prepare('UPDATE dm_conversations SET last_message_at=? WHERE id=?').run(timestamp, conversation.id);
        await db.prepare('UPDATE dm_members SET last_read_id=? WHERE conversation_id=? AND user_id=?').run(messageId, conversation.id, request.user.id);
      });
    } catch (error) {
      const raced = await findPrevious();
      if (raced) return retry(raced);
      if (error.code === '23505' || [19, 1555, 2067].includes(error.errcode)) return fail(reply, 409, 'Um dos anexos já foi publicado. Selecione o arquivo novamente.');
      throw error;
    }
    const peerMuted = Boolean((await db.prepare('SELECT muted FROM dm_members WHERE conversation_id=? AND user_id=?').get(conversation.id, conversation.peerId))?.muted);
    emit(conversation.peerId, 'dm', { conversationId: conversation.id, messageId, from: { id: request.user.id, name: request.user.username }, preview: body ? preview(body).slice(0, 90) : 'Enviou um anexo', muted: peerMuted });
    emit(request.user.id, 'dm', { conversationId: conversation.id, messageId, from: { id: request.user.id, name: request.user.username }, mine: true });
    const sent = { id: messageId, name: request.user.username, text: body, timestamp, channel, user_id: request.user.id, reply_to_id: replyTo, edited_at: null };
    return reply.code(201).send(shape(await serializeMessages([sent], request.user), request.user)[0]);
  });
  async function ownDirectMessage(request) {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id)) return null;
    const message = await db.prepare(`SELECT ${FIELDS} FROM messages WHERE id=? AND deleted_at IS NULL`).get(id);
    if (!message || !message.channel.startsWith('dm:')) return null;
    const conversation = await conversationFor(request.user, message.channel.slice(3));
    return conversation ? { message, conversation } : null;
  }
  app.patch('/dm/messages/:id', guard, async (request, reply) => {
    const found = await ownDirectMessage(request);
    if (!found) return fail(reply, 404, 'Mensagem não encontrada.');
    if (found.message.user_id !== request.user.id) return fail(reply, 403, 'Você só pode editar suas próprias mensagens.');
    const text = request.body?.text;
    if (typeof text !== 'string' || text.trim().length > 2000) return fail(reply, 400, 'A mensagem pode ter até 2000 caracteres.');
    if (!text.trim() && !(await messageMedia.all(found.message.id)).length) return fail(reply, 400, 'A mensagem não pode ficar vazia. Exclua-a se preferir.');
    const editedAt = Date.now();
    await db.transaction(async () => {
      await db.prepare('UPDATE messages SET text=?,edited_at=? WHERE id=?').run(storeText(text.trim(), false), editedAt, found.message.id);
      await db.prepare("DELETE FROM message_events WHERE message_id=? AND kind='edited'").run(found.message.id);
      await db.prepare("INSERT INTO message_events(message_id,channel,kind) VALUES(?,?,'edited')").run(found.message.id, found.message.channel);
    });
    for (const id of [request.user.id, found.conversation.peerId]) emit(id, 'dm-update', { conversationId: found.conversation.id });
    return shape(await serializeMessages([{ ...found.message, text: text.trim(), edited_at: editedAt }], request.user), request.user)[0];
  });
  app.delete('/dm/messages/:id', guard, async (request, reply) => {
    const found = await ownDirectMessage(request);
    if (!found) return fail(reply, 404, 'Mensagem não encontrada.');
    // Nem administradores da comunidade podem excluir mensagens privadas de outras pessoas.
    if (found.message.user_id !== request.user.id) return fail(reply, 403, 'Você só pode excluir suas próprias mensagens.');
    await db.transaction(async () => {
      const media = await messageMedia.all(found.message.id);
      await db.prepare('DELETE FROM message_attachments WHERE message_id=?').run(found.message.id);
      for (const attachment of media) await db.prepare('DELETE FROM attachments WHERE id=?').run(attachment.id);
      await db.prepare("UPDATE messages SET text='',deleted_at=? WHERE id=?").run(Date.now(), found.message.id);
      await db.prepare("INSERT INTO message_events(message_id,channel,kind) VALUES(?,?,'deleted')").run(found.message.id, found.message.channel);
    });
    for (const id of [request.user.id, found.conversation.peerId]) emit(id, 'dm-update', { conversationId: found.conversation.id });
    return { ok: true, id: found.message.id };
  });
  app.post('/dm/conversations/:id/read', guard, async (request, reply) => {
    const conversation = await conversationFor(request.user, request.params.id);
    const messageId = request.body?.messageId;
    if (!conversation) return fail(reply, 404, 'Conversa não encontrada.');
    if (!Number.isSafeInteger(messageId) || messageId < 0) return fail(reply, 400, 'Mensagem inválida.');
    const result = await db.prepare('UPDATE dm_members SET last_read_id=? WHERE conversation_id=? AND user_id=? AND last_read_id<?').run(messageId, conversation.id, request.user.id, messageId);
    if (result.changes) { emit(request.user.id, 'read', { conversationId: conversation.id }); emit(conversation.peerId, 'peer-read', { conversationId: conversation.id, messageId }); }
    return { ok: true };
  });
  app.post('/dm/conversations/:id/typing', { ...guard, config: { rateLimit: { max: 40, timeWindow: '1 minute' } } }, async (request, reply) => {
    const conversation = await conversationFor(request.user, request.params.id);
    if (!conversation) return fail(reply, 404, 'Conversa não encontrada.');
    if (await canMessage(request.user, conversation)) emit(conversation.peerId, 'typing', { conversationId: conversation.id, userId: request.user.id });
    return { ok: true };
  });

  // --- Chamadas privadas ---
  app.post('/dm/calls', { ...guard, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    const conversation = await conversationFor(request.user, request.body?.conversationId);
    if (!conversation) return fail(reply, 404, 'Conversa não encontrada.');
    const video = request.body?.video === true;
    const peer = await activeUser(conversation.peerId);
    if (!peer || !permits(await relation(request.user.id, peer.id), settingsOf(peer.id).calls)) return fail(reply, 403, 'Esta pessoa não está recebendo chamadas suas.');
    if (callOf(request.user.id)) return fail(reply, 409, 'Você já está em uma chamada privada.');
    if (callOf(peer.id)) return fail(reply, 409, 'Esta pessoa está em outra chamada.');
    const call = { id: randomUUID(), conversationId: conversation.id, room: 'dm-call-' + randomUUID(), callerId: request.user.id, calleeId: peer.id, video, state: 'ringing', createdAt: Date.now() };
    calls.set(call.id, call);
    call.ringTimer = setTimeout(() => { if (call.state === 'ringing') endCall(call, 'missed'); }, ringTimeoutMs);
    call.ringTimer.unref?.();
    // A sala é limitada; o acesso depende de credenciais emitidas somente para os dois participantes.
    try { await roomService.createRoom?.({ name: call.room, emptyTimeout: 120, maxParticipants: 6 }); } catch { /* O LiveKit cria a sala ao entrar. */ }
    await announceCall(call);
    return reply.code(201).send({ call: await publicCall(call, request.user.id), ...(await callToken(request.user, call)) });
  });
  async function participantCall(request, reply) {
    const call = calls.get(request.params.id);
    if (!call || (call.callerId !== request.user.id && call.calleeId !== request.user.id)) { fail(reply, 404, 'Chamada não encontrada ou já encerrada.'); return null; }
    return call;
  }
  app.post('/dm/calls/:id/accept', guard, async (request, reply) => {
    const call = await participantCall(request, reply); if (!call) return reply;
    if (call.calleeId !== request.user.id || call.state !== 'ringing') return fail(reply, 409, 'Esta chamada não está mais aguardando resposta.');
    call.state = 'active'; call.answeredAt = Date.now(); clearTimeout(call.ringTimer);
    await announceCall(call);
    return { call: await publicCall(call, request.user.id), ...(await callToken(request.user, call)) };
  });
  app.post('/dm/calls/:id/decline', guard, async (request, reply) => {
    const call = await participantCall(request, reply); if (!call) return reply;
    if (call.calleeId !== request.user.id || call.state !== 'ringing') return fail(reply, 409, 'Esta chamada não está mais aguardando resposta.');
    endCall(call, 'declined');
    return { ok: true };
  });
  app.post('/dm/calls/:id/end', guard, async (request, reply) => {
    const call = await participantCall(request, reply); if (!call) return reply;
    endCall(call, call.state === 'ringing' ? (call.callerId === request.user.id ? 'canceled' : 'declined') : 'ended');
    return { ok: true };
  });
  app.post('/dm/calls/:id/token', { ...guard, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const call = await participantCall(request, reply); if (!call) return reply;
    if (call.state !== 'active' && call.callerId !== request.user.id) return fail(reply, 409, 'Atenda a chamada antes de entrar.');
    return { call: await publicCall(call, request.user.id), ...(await callToken(request.user, call)) };
  });

  return {
    enabled,
    presenceOf,
    touch(userId, isIdle) {
      const previous = Boolean(idle.get(userId));
      if (isIdle) idle.set(userId, true); else idle.delete(userId);
      if (previous !== Boolean(isIdle)) void announcePresence(userId);
    },
    // Uploads e downloads de anexos privados exigem participação na conversa.
    async canUseConversation(user, channel) {
      if (!enabled || typeof channel !== 'string' || !channel.startsWith('dm:')) return false;
      return Boolean(await conversationFor(user, channel.slice(3)));
    },
  };
}
