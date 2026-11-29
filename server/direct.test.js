import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { TokenVerifier } from 'livekit-server-sdk';
import sharp from 'sharp';
import { createApp } from './app.js';

const origin = 'http://localhost:5173';
const password = randomBytes(24).toString('base64url');
const apiSecret = randomBytes(32).toString('hex');

async function community(extra = {}) {
  const deleted = [];
  const roomService = { listRooms: async () => [], listParticipants: async () => [], createRoom: async () => ({}), deleteRoom: async name => { deleted.push(name); } };
  const token = randomBytes(32).toString('base64url');
  const app = await createApp({ dbPath: ':memory:', apiKey: 'testkey', apiSecret, serverUrl: 'ws://localhost:7880', logger: false, secureCookies: false, allowedOrigins: [origin], ownerSetupToken: token, roomService, ...extra });
  const headers = response => ({ origin, cookie: response.cookies[0].name + '=' + response.cookies[0].value, 'x-csrf-token': response.json().csrf });
  const owner = await app.inject({ method: 'POST', url: '/auth/setup', headers: { origin }, payload: { token, password } });
  const admin = headers(owner);
  async function member(username) {
    const invite = await app.inject({ method: 'POST', url: '/admin/invites', headers: admin, payload: {} });
    const created = await app.inject({ method: 'POST', url: '/auth/register', headers: { origin }, payload: { token: invite.json().token, username, password } });
    assert.equal(created.statusCode, 201);
    return { headers: headers(created), id: created.json().user.id, name: username };
  }
  const as = person => (method, url, payload, extraHeaders = {}) => app.inject({ method, url, payload, headers: { ...(person.headers || person), ...extraHeaders } });
  return { app, admin: { headers: admin, id: owner.json().user.id }, member, as, deleted };
}

test('amizades: solicitação, aceite, recusa, cancelamento, remoção e privacidade', async () => {
  const { app, member, as } = await community();
  try {
    const ana = await member('Ana'), bia = await member('Bia'), caio = await member('Caio');
    const A = as(ana), B = as(bia), C = as(caio);
    assert.equal((await A('POST', '/friends/requests', { username: 'ana' })).statusCode, 400);
    assert.equal((await A('POST', '/friends/requests', { username: 'Ninguém' })).statusCode, 404);
    assert.equal((await A('POST', '/friends/requests', { username: 'bia' })).statusCode, 201);
    assert.equal((await A('POST', '/friends/requests', { username: 'Bia' })).statusCode, 409);
    let state = (await B('GET', '/connections')).json();
    assert.equal(state.incoming[0].user.id, ana.id);
    assert.equal((await C('POST', '/friends/requests/' + ana.id + '/accept')).statusCode, 404);
    assert.equal((await B('POST', '/friends/requests/' + ana.id + '/accept')).statusCode, 200);
    state = (await A('GET', '/connections')).json();
    assert.equal(state.friends[0].user.id, bia.id);
    assert.ok(['online', 'offline', 'away', 'busy'].includes(state.friends[0].user.status));
    // Pedido cruzado vira amizade e o identificador único também funciona.
    assert.equal((await C('POST', '/friends/requests', { userId: ana.id })).statusCode, 201);
    assert.equal((await A('POST', '/friends/requests', { username: caio.id })).json().status, 'friends');
    assert.equal((await A('DELETE', '/friends/' + caio.id)).statusCode, 200);
    assert.equal((await A('GET', '/connections')).json().friends.length, 1);
    // Cancelar e recusar.
    assert.equal((await C('POST', '/friends/requests', { userId: bia.id })).statusCode, 201);
    assert.equal((await C('DELETE', '/friends/requests/' + bia.id)).statusCode, 200);
    assert.equal((await B('GET', '/connections')).json().incoming.length, 0);
    assert.equal((await C('POST', '/friends/requests', { userId: bia.id })).statusCode, 201);
    assert.equal((await B('DELETE', '/friends/requests/' + caio.id)).statusCode, 200);
    // Quem não aceita solicitações não as recebe.
    assert.equal((await B('PATCH', '/connections/settings', { friendRequests: 'nobody', status: 'busy' })).statusCode, 200);
    assert.equal((await B('PATCH', '/connections/settings', { status: 'dormindo' })).statusCode, 400);
    assert.equal((await C('POST', '/friends/requests', { userId: bia.id })).statusCode, 403);
    assert.equal((await B('GET', '/connections')).json().me.status, 'busy');
  } finally { await app.close(); }
});

test('mensagens diretas são privadas, editáveis e protegidas contra administradores', async () => {
  const { app, admin, member, as } = await community();
  try {
    const ana = await member('Ana'), bia = await member('Bia'), caio = await member('Caio');
    const A = as(ana), B = as(bia), C = as(caio), Admin = as(admin);
    const opened = await A('POST', '/dm/conversations', { userId: bia.id });
    assert.equal(opened.statusCode, 200);
    const id = opened.json().conversation.id;
    assert.equal((await B('POST', '/dm/conversations', { userId: ana.id })).json().conversation.id, id);
    const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } }).png().toBuffer();
    const attachmentId = randomUUID();
    assert.equal((await C('POST', '/uploads', image, { 'content-type': 'application/octet-stream', 'x-upload-id': randomUUID(), 'x-upload-channel': 'dm:' + id })).statusCode, 400);
    assert.equal((await A('POST', '/uploads', image, { 'content-type': 'application/octet-stream', 'x-upload-id': attachmentId, 'x-upload-channel': 'dm:' + id })).statusCode, 201);
    const sent = await A('POST', '/dm/conversations/' + id + '/messages', { clientId: randomUUID(), text: 'Segredo', attachmentIds: [attachmentId] });
    assert.equal(sent.statusCode, 201);
    const messageId = sent.json().id;
    assert.equal((await B('GET', '/connections')).json().conversations[0].unread, 1);
    const reply = await B('POST', '/dm/conversations/' + id + '/messages', { clientId: randomUUID(), text: 'Recebido', replyTo: messageId });
    assert.equal(reply.json().reply.text, 'Segredo');
    assert.equal((await B('GET', '/connections')).json().conversations[0].unread, 0);
    assert.equal((await A('GET', '/connections')).json().conversations[0].unread, 1);
    assert.equal((await A('POST', '/dm/conversations/' + id + '/read', { messageId: reply.json().id })).statusCode, 200);
    assert.equal((await A('GET', '/connections')).json().conversations[0].unread, 0);
    // Terceiros e administradores não leem, não baixam e não apagam.
    for (const person of [C, Admin]) {
      assert.equal((await person('GET', '/dm/conversations/' + id + '/messages')).statusCode, 404);
      assert.equal((await person('GET', '/media/' + attachmentId)).statusCode, 404);
      assert.equal((await person('DELETE', '/messages/' + messageId)).statusCode, 404);
      assert.equal((await person('DELETE', '/dm/messages/' + messageId)).statusCode, 404);
      assert.equal((await person('POST', '/dm/conversations/' + id + '/messages', { clientId: randomUUID(), text: 'Intruso' })).statusCode, 404);
    }
    assert.equal((await Admin('GET', '/messages?channel=dm:' + id)).statusCode, 400);
    assert.equal((await B('GET', '/media/' + attachmentId)).statusCode, 200);
    assert.equal((await Admin('GET', '/connections')).json().conversations.length, 0);
    // Só o autor edita ou apaga.
    assert.equal((await B('PATCH', '/dm/messages/' + messageId, { text: 'Alterado' })).statusCode, 403);
    assert.equal((await B('DELETE', '/dm/messages/' + messageId)).statusCode, 403);
    const before = (await B('GET', '/dm/conversations/' + id + '/messages')).json();
    assert.equal(before.messages.length, 2);
    const edited = await A('PATCH', '/dm/messages/' + messageId, { text: 'Segredo editado' });
    assert.equal(edited.statusCode, 200); assert.ok(edited.json().edited_at);
    const delta = (await B('GET', '/dm/conversations/' + id + '/messages?since=' + before.cursor)).json();
    assert.equal(delta.messages[0].text, 'Segredo editado');
    assert.equal((await A('DELETE', '/dm/messages/' + messageId)).statusCode, 200);
    const afterDelete = (await B('GET', '/dm/conversations/' + id + '/messages?since=' + delta.cursor)).json();
    assert.deepEqual(afterDelete.deletedIds, [messageId]);
    assert.equal((await B('GET', '/media/' + attachmentId)).statusCode, 404);
    // Mensagens privadas não aparecem nos canais públicos.
    assert.equal((await A('GET', '/messages?channel=general')).json().messages.length, 0);
    // Silenciar.
    assert.equal((await B('PATCH', '/dm/conversations/' + id, { muted: true })).statusCode, 200);
    assert.equal((await B('GET', '/connections')).json().conversations[0].muted, true);
  } finally { await app.close(); }
});

test('bloqueio, privacidade de mensagens e denúncias', async () => {
  const { app, admin, member, as } = await community();
  try {
    const ana = await member('Ana'), bia = await member('Bia');
    const A = as(ana), B = as(bia), Admin = as(admin);
    assert.equal((await B('PATCH', '/connections/settings', { messages: 'friends' })).statusCode, 200);
    assert.equal((await A('POST', '/dm/conversations', { userId: bia.id })).statusCode, 403);
    assert.equal((await B('PATCH', '/connections/settings', { messages: 'everyone' })).statusCode, 200);
    const id = (await A('POST', '/dm/conversations', { userId: bia.id })).json().conversation.id;
    const message = await A('POST', '/dm/conversations/' + id + '/messages', { clientId: randomUUID(), text: 'Mensagem ruim' });
    assert.equal((await B('POST', '/blocks/' + ana.id)).statusCode, 200);
    assert.equal((await A('POST', '/dm/conversations/' + id + '/messages', { clientId: randomUUID(), text: 'Ainda aí?' })).statusCode, 403);
    assert.equal((await B('POST', '/dm/conversations/' + id + '/messages', { clientId: randomUUID(), text: 'Bloqueei' })).statusCode, 403);
    assert.equal((await A('POST', '/friends/requests', { userId: bia.id })).statusCode, 403);
    assert.equal((await A('POST', '/dm/calls', { conversationId: id })).statusCode, 403);
    assert.equal((await B('GET', '/connections')).json().blocked[0].id, ana.id);
    assert.equal((await A('GET', '/connections')).json().conversations[0].canMessage, false);
    // A denúncia só inclui a mensagem que quem denuncia escolheu enviar.
    assert.equal((await B('POST', '/reports', { userId: ana.id, reason: 'assedio', details: 'Insistente', messageId: message.json().id })).statusCode, 201);
    assert.equal((await B('POST', '/reports', { userId: ana.id, reason: 'qualquer' })).statusCode, 400);
    assert.equal((await A('GET', '/admin/reports')).statusCode, 403);
    const reports = (await Admin('GET', '/admin/reports')).json().reports;
    assert.equal(reports[0].messageText, 'Mensagem ruim'); assert.equal(reports[0].target, 'Ana');
    assert.equal((await Admin('PATCH', '/admin/reports/' + reports[0].id, { resolved: true })).statusCode, 200);
    assert.equal((await B('DELETE', '/blocks/' + ana.id)).statusCode, 200);
    assert.equal((await A('POST', '/dm/conversations/' + id + '/messages', { clientId: randomUUID(), text: 'Desculpa' })).statusCode, 201);
  } finally { await app.close(); }
});

test('chamadas privadas emitem acesso apenas aos dois participantes', async () => {
  const { app, member, as, deleted } = await community({ ringTimeoutMs: 200 });
  try {
    const ana = await member('Ana'), bia = await member('Bia'), caio = await member('Caio');
    const A = as(ana), B = as(bia), C = as(caio);
    const id = (await A('POST', '/dm/conversations', { userId: bia.id })).json().conversation.id;
    // Por padrão, só amigos ligam.
    assert.equal((await A('POST', '/dm/calls', { conversationId: id })).statusCode, 403);
    await A('POST', '/friends/requests', { userId: bia.id }); await B('POST', '/friends/requests/' + ana.id + '/accept');
    const started = await A('POST', '/dm/calls', { conversationId: id, video: true });
    assert.equal(started.statusCode, 201);
    const call = started.json().call;
    assert.equal(call.state, 'ringing'); assert.equal(call.video, true);
    const grant = await new TokenVerifier('testkey', apiSecret).verify(started.json().token);
    assert.match(grant.video.room, /^dm-call-/); assert.equal(grant.sub.split(':')[0], ana.id);
    assert.equal((await A('POST', '/dm/calls', { conversationId: id })).statusCode, 409);
    assert.equal((await B('GET', '/connections')).json().call.direction, 'incoming');
    for (const route of ['accept', 'decline', 'token', 'end']) assert.equal((await C('POST', '/dm/calls/' + call.id + '/' + route)).statusCode, 404);
    assert.equal((await B('POST', '/dm/calls/' + call.id + '/token')).statusCode, 409);
    assert.equal((await A('POST', '/dm/calls/' + call.id + '/accept')).statusCode, 409);
    const accepted = await B('POST', '/dm/calls/' + call.id + '/accept');
    assert.equal(accepted.statusCode, 200);
    assert.equal((await new TokenVerifier('testkey', apiSecret).verify(accepted.json().token)).video.room, grant.video.room);
    assert.equal((await A('POST', '/dm/calls/' + call.id + '/token')).statusCode, 200);
    // A sala privada não é aceita no emissor de acesso dos canais públicos.
    assert.equal((await C('POST', '/token', { room: grant.video.room })).statusCode, 400);
    assert.equal((await B('POST', '/dm/calls/' + call.id + '/end')).statusCode, 200);
    assert.deepEqual(deleted, [grant.video.room]);
    assert.equal((await A('GET', '/connections')).json().call, null);
    // Chamadas não atendidas expiram.
    const missed = (await A('POST', '/dm/calls', { conversationId: id })).json().call;
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal((await B('POST', '/dm/calls/' + missed.id + '/accept')).statusCode, 404);
  } finally { await app.close(); }
});

test('eventos em tempo real chegam somente ao destinatário autenticado', async () => {
  const { app, member, as } = await community();
  try {
    const ana = await member('Ana'), bia = await member('Bia');
    await app.listen({ host: '127.0.0.1', port: 0 });
    const base = 'http://127.0.0.1:' + app.server.address().port;
    assert.equal((await fetch(base + '/events')).status, 401);
    const controller = new AbortController();
    const response = await fetch(base + '/events', { headers: { cookie: bia.headers.cookie }, signal: controller.signal });
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let received = '';
    async function until(text) { while (!received.includes(text)) { const { value, done } = await reader.read(); if (done) throw Error('Fluxo encerrado'); received += decoder.decode(value); } }
    await until('event: ready');
    await as(ana)('POST', '/friends/requests', { userId: bia.id });
    await until('event: friend-request');
    assert.match(received, /"name":"Ana"/);
    controller.abort();
  } finally { await app.close(); }
});

test('GIF numa conversa privada aparece como "GIF" na lista de conversas', async () => {
  const { app, member, as } = await community();
  try {
    const ana = await member('Ana'), bia = await member('Bia');
    const A = as(ana), B = as(bia);
    const id = (await A('POST', '/dm/conversations', { userId: bia.id })).json().conversation.id;
    assert.equal((await A('POST', '/dm/conversations/' + id + '/messages', { clientId: randomUUID(), text: '[[giphy:abc123]]', attachmentIds: [] })).statusCode, 201);
    const listed = (await B('GET', '/connections')).json();
    const conversation = (listed.conversations ?? []).find(item => item.id === id);
    assert.equal(conversation?.lastMessage?.text, 'GIF');
    const messages = (await B('GET', '/dm/conversations/' + id + '/messages')).json().messages;
    assert.equal(messages.at(-1).text, '[[giphy:abc123]]', 'a mensagem guarda o GIF para o chat exibir');
  } finally { await app.close(); }
});
