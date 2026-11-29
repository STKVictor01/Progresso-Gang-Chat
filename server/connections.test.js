import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { TokenVerifier } from 'livekit-server-sdk';
import { createApp } from './app.js';
import { dmChannel, dmParticipants } from './connections.js';

const origin = 'http://localhost:5173';
const password = randomBytes(24).toString('base64url');
const apiSecret = randomBytes(32).toString('hex');
const deleted = [];
const base = { apiKey:'testkey', apiSecret, serverUrl:'ws://localhost:7880', logger:false, secureCookies:false, allowedOrigins:[origin], roomService:{ listRooms:async () => [], listParticipants:async () => [], deleteRoom:async name => { deleted.push(name); } } };
const auth = result => ({ origin, cookie:'pg_session=' + result.cookies.find(cookie => cookie.name === 'pg_session').value, 'x-csrf-token':result.json().csrf, id:result.json().user.id });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'gang-connections-')), token = randomBytes(32).toString('base64url');
  const activityLogPath = join(dir, 'activity.jsonl');
  const app = await createApp({ ...base, dbPath:join(dir, 'chat.sqlite'), activityLogPath, ownerSetupToken:token });
  const call = (who, method, url, payload, extra = {}) => { const { id, ...headers } = who ?? {}; return app.inject({ headers:{ origin, ...headers, ...extra }, method, url, payload }); };
  const admin = auth(await call(null, 'POST', '/auth/setup', { token, password }));
  const register = async name => auth(await call(null, 'POST', '/auth/register', { token:(await call(admin, 'POST', '/admin/invites', {})).json().token, username:name, password }));
  return { dir, app, call, admin, register, activityLogPath, close:async () => { await app.close(); rmSync(dir, { recursive:true, force:true }); } };
}

test('canal privado só aceita o formato dm:<menor>:<maior> com dois ids', () => {
  const a = randomUUID(), b = randomUUID();
  const channel = dmChannel(a, b);
  assert.deepEqual(dmParticipants(channel), [a, b].sort());
  assert.equal(dmParticipants('dm:' + [a, b].sort().reverse().join(':')), null);
  assert.equal(dmParticipants('dm:' + a + ':' + a), null);
  assert.equal(dmParticipants('general'), null);
});

test('amizades: pedido, aceite, recusa, cancelamento, privacidade e bloqueio', async () => {
  const t = await setup();
  try {
    const ana = await t.register('Ana'), bia = await t.register('Bia'), caio = await t.register('Caio');
    assert.equal((await t.call(ana, 'POST', '/friends', { username:'ninguém' })).statusCode, 404);
    assert.equal((await t.call(ana, 'POST', '/friends', { username:'ana' })).statusCode, 403, 'não adiciona a si mesma');
    assert.equal((await t.call({ ...ana, 'x-csrf-token':'errado' }, 'POST', '/friends', { username:'Bia' })).statusCode, 403, 'exige CSRF');
    assert.equal((await t.call(ana, 'POST', '/friends', { username:'@bia' })).json().status, 'outgoing');
    let bView = (await t.call(bia, 'GET', '/connections')).json();
    assert.deepEqual(bView.incoming, [ana.id]);
    assert.equal((await t.call(ana, 'POST', '/friends/' + bia.id + '/accept', {})).statusCode, 404, 'quem pediu não aceita o próprio pedido');
    assert.equal((await t.call(bia, 'POST', '/friends/' + ana.id + '/accept', {})).json().status, 'friends');
    assert.deepEqual((await t.call(ana, 'GET', '/connections')).json().friends, [bia.id]);
    // Pedido de volta aceita direto.
    await t.call(caio, 'POST', '/friends', { userId:ana.id });
    assert.equal((await t.call(ana, 'POST', '/friends', { userId:caio.id })).json().status, 'friends');
    // Cancelar e recusar usam a mesma rota.
    assert.equal((await t.call(ana, 'DELETE', '/friends/' + caio.id)).statusCode, 200);
    assert.deepEqual((await t.call(caio, 'GET', '/connections')).json().friends, []);
    // Privacidade: ninguém pode pedir.
    assert.equal((await t.call(caio, 'PATCH', '/connections/settings', { friendRequests:'nobody' })).statusCode, 200);
    assert.equal((await t.call(ana, 'POST', '/friends', { userId:caio.id })).statusCode, 403);
    assert.equal((await t.call(caio, 'PATCH', '/connections/settings', { friendRequests:'qualquer' })).statusCode, 400);
    // Bloqueio desfaz a amizade e impede novos pedidos nos dois sentidos.
    assert.equal((await t.call(bia, 'POST', '/blocks/' + ana.id, {})).statusCode, 200);
    assert.deepEqual((await t.call(ana, 'GET', '/connections')).json().friends, []);
    assert.equal((await t.call(ana, 'POST', '/friends', { userId:bia.id })).statusCode, 403);
    assert.equal((await t.call(bia, 'POST', '/friends', { userId:ana.id })).statusCode, 403);
    assert.deepEqual((await t.call(bia, 'GET', '/connections')).json().blocked, [ana.id]);
    assert.equal((await t.call(bia, 'DELETE', '/blocks/' + ana.id)).statusCode, 200);
    assert.equal((await t.call(ana, 'POST', '/friends', { userId:bia.id })).json().status, 'outgoing');
  } finally { await t.close(); }
});

test('mensagens privadas: só os dois participantes; administrador não lê, não apaga e não baixa anexos', async () => {
  const t = await setup();
  try {
    const ana = await t.register('Ana'), bia = await t.register('Bia'), caio = await t.register('Caio');
    // Padrão: só amigos trocam mensagens.
    assert.equal((await t.call(ana, 'POST', '/dm/open', { userId:bia.id })).statusCode, 403);
    await t.call(ana, 'POST', '/friends', { userId:bia.id }); await t.call(bia, 'POST', '/friends/' + ana.id + '/accept', {});
    const opened = (await t.call(ana, 'POST', '/dm/open', { userId:bia.id })).json();
    const channel = opened.channel;
    assert.equal(channel, dmChannel(ana.id, bia.id));
    const secret = 'segredo da conversa privada';
    const sent = await t.call(ana, 'POST', '/messages', { channel, text:secret, clientId:randomUUID() });
    assert.equal(sent.statusCode, 201);
    const id = sent.json().id;
    assert.deepEqual((await t.call(bia, 'GET', '/messages?channel=' + encodeURIComponent(channel))).json().messages.map(message => message.text), [secret]);
    for (const outsider of [caio, t.admin]) {
      assert.equal((await t.call(outsider, 'GET', '/messages?channel=' + encodeURIComponent(channel))).statusCode, 404);
      assert.equal((await t.call(outsider, 'POST', '/messages', { channel, text:'intruso', clientId:randomUUID() })).statusCode, 404);
      assert.equal((await t.call(outsider, 'GET', '/pins?channel=' + encodeURIComponent(channel))).statusCode, 404);
      assert.equal((await t.call(outsider, 'POST', '/messages/' + id + '/pin', {})).statusCode, 404);
      assert.equal((await t.call(outsider, 'POST', '/dm/read', { channel, messageId:id })).statusCode, 404);
    }
    assert.equal((await t.call(t.admin, 'DELETE', '/messages/' + id)).statusCode, 403, 'admin não apaga mensagem privada');
    assert.equal((await t.call(bia, 'GET', '/messages?channel=' + encodeURIComponent(channel))).json().messages[0].canDelete, false);
    // Canal privado forjado com outra pessoa não existe.
    assert.equal((await t.call(caio, 'GET', '/messages?channel=' + encodeURIComponent(dmChannel(caio.id, ana.id)))).statusCode, 404);

    // Anexo privado: só os participantes abrem.
    const { default:sharp } = await import('sharp');
    const image = await sharp({ create:{ width:2, height:2, channels:3, background:'blue' } }).png().toBuffer(), uploadId = randomUUID();
    assert.equal((await t.call(caio, 'POST', '/uploads', image, { 'content-type':'application/octet-stream', 'x-upload-id':randomUUID(), 'x-upload-channel':channel })).statusCode, 400, 'intruso não envia arquivo para a conversa');
    assert.equal((await t.call(ana, 'POST', '/uploads', image, { 'content-type':'application/octet-stream', 'x-upload-id':uploadId, 'x-upload-channel':channel })).statusCode, 201);
    assert.equal((await t.call(ana, 'POST', '/messages', { channel, text:'', attachmentIds:[uploadId], clientId:randomUUID() })).statusCode, 201);
    assert.equal((await t.call(bia, 'GET', '/media/' + uploadId)).statusCode, 200);
    for (const outsider of [caio, t.admin]) assert.equal((await t.call(outsider, 'GET', '/media/' + uploadId)).statusCode, 404);

    // Digitando, lidas e edição.
    assert.equal((await t.call(bia, 'POST', '/dm/typing', { channel })).statusCode, 200);
    assert.deepEqual((await t.call(ana, 'GET', '/messages?channel=' + encodeURIComponent(channel))).json().typing, [bia.id]);
    let thread = (await t.call(bia, 'GET', '/connections')).json().threads[0];
    assert.equal(thread.unread, 2); assert.equal(thread.userId, ana.id); assert.equal(thread.last.fromMe, false);
    const cursor = (await t.call(bia, 'GET', '/messages?channel=' + encodeURIComponent(channel))).json().cursor;
    assert.equal((await t.call(bia, 'PATCH', '/messages/' + id, { text:'invadindo' })).statusCode, 403, 'só o autor edita');
    const edited = await t.call(ana, 'PATCH', '/messages/' + id, { text:'segredo corrigido' });
    assert.equal(edited.statusCode, 200); assert.ok(edited.json().editedAt);
    const update = (await t.call(bia, 'GET', '/messages?channel=' + encodeURIComponent(channel) + '&since=' + cursor)).json();
    assert.deepEqual(update.messages.map(message => message.text), ['segredo corrigido'], 'a edição chega a quem está com a conversa aberta');
    await t.call(bia, 'POST', '/dm/read', { channel, messageId:update.messages.at(-1).id + 1 });
    assert.equal((await t.call(bia, 'GET', '/connections')).json().threads[0].unread, 0);

    // Bloqueio impede novas mensagens, mas o histórico continua para os dois.
    await t.call(bia, 'POST', '/blocks/' + ana.id, {});
    assert.equal((await t.call(ana, 'POST', '/messages', { channel, text:'oi?', clientId:randomUUID() })).statusCode, 403);
    assert.equal((await t.call(ana, 'GET', '/messages?channel=' + encodeURIComponent(channel))).statusCode, 200);

    // O log administrativo não diz com quem cada um conversa nem o conteúdo.
    const log = readFileSync(t.activityLogPath, 'utf8');
    assert.ok(log.includes('conversa privada'));
    assert.ok(!log.includes(channel) && !log.includes(secret) && !log.includes(bia.id));
  } finally { await t.close(); }
});

test('chamadas privadas: só amigos, só os dois entram na sala e terceiros não interferem', async () => {
  const t = await setup();
  try {
    const ana = await t.register('Ana'), bia = await t.register('Bia'), caio = await t.register('Caio');
    assert.equal((await t.call(ana, 'POST', '/calls', { userId:bia.id, video:false })).statusCode, 403, 'padrão: só amigos ligam');
    await t.call(ana, 'POST', '/friends', { userId:bia.id }); await t.call(bia, 'POST', '/friends/' + ana.id + '/accept', {});
    const started = await t.call(ana, 'POST', '/calls', { userId:bia.id, video:true });
    assert.equal(started.statusCode, 201);
    const { call, token } = started.json();
    const grant = await new TokenVerifier('testkey', apiSecret).verify(token);
    assert.match(grant.video.room, /^dm-[0-9a-f-]{36}$/);
    assert.equal(grant.video.canPublishData, false);
    // A sala privada não sai pela rota de canais de voz.
    assert.equal((await t.call(caio, 'POST', '/token', { room:grant.video.room })).statusCode, 400);
    assert.deepEqual((await t.call(bia, 'GET', '/calls')).json().calls.map(item => [item.direction, item.state, item.video]), [['incoming', 'ringing', true]]);
    assert.deepEqual((await t.call(caio, 'GET', '/calls')).json().calls, [], 'terceiros não veem a chamada');
    for (const route of ['accept', 'join', 'decline', 'end']) assert.equal((await t.call(caio, 'POST', '/calls/' + call.id + '/' + route, {})).statusCode, 404);
    assert.equal((await t.call(ana, 'POST', '/calls/' + call.id + '/accept', {})).statusCode, 409, 'quem liga não atende');
    const accepted = await t.call(bia, 'POST', '/calls/' + call.id + '/accept', {});
    assert.equal(accepted.statusCode, 200);
    assert.equal((await new TokenVerifier('testkey', apiSecret).verify(accepted.json().token)).video.room, grant.video.room);
    assert.equal((await t.call(ana, 'GET', '/calls')).json().calls[0].state, 'active');
    assert.equal((await t.call(ana, 'POST', '/calls/' + call.id + '/join', {})).statusCode, 200, 'volta para a chamada depois de recarregar');
    assert.equal((await t.call(caio, 'POST', '/calls', { userId:ana.id, video:false })).statusCode, 403);
    assert.equal((await t.call(ana, 'POST', '/calls/' + call.id + '/end', {})).statusCode, 200);
    assert.equal((await t.call(bia, 'GET', '/calls')).json().calls[0].state, 'ended');
    assert.ok(deleted.includes(grant.video.room), 'a sala é encerrada no LiveKit');
    // Recusar e bloquear.
    const second = (await t.call(ana, 'POST', '/calls', { userId:bia.id, video:false })).json().call;
    assert.equal((await t.call(bia, 'POST', '/calls/' + second.id + '/decline', {})).json().call.state, 'declined');
    await t.call(bia, 'PATCH', '/connections/settings', { calls:'nobody' });
    assert.equal((await t.call(ana, 'POST', '/calls', { userId:bia.id, video:false })).statusCode, 403);
    await t.call(bia, 'PATCH', '/connections/settings', { calls:'friends' });
    await t.call(bia, 'POST', '/blocks/' + ana.id, {});
    assert.equal((await t.call(ana, 'POST', '/calls', { userId:bia.id, video:false })).statusCode, 403);
  } finally { await t.close(); }
});

test('status: online, ausente, ocupado e offline', async () => {
  const t = await setup();
  try {
    const ana = await t.register('Ana'), bia = await t.register('Bia');
    await t.call(ana, 'POST', '/friends', { userId:bia.id }); await t.call(bia, 'POST', '/friends/' + ana.id + '/accept', {});
    const statusOfBia = async () => (await t.call(ana, 'GET', '/connections')).json().status[bia.id];
    assert.equal(await statusOfBia(), 'offline');
    await t.call(bia, 'GET', '/presence'); assert.equal(await statusOfBia(), 'online');
    await t.call(bia, 'GET', '/presence?idle=1'); assert.equal(await statusOfBia(), 'away');
    await t.call(bia, 'GET', '/presence'); await t.call(bia, 'PATCH', '/connections/settings', { availability:'busy' });
    assert.equal(await statusOfBia(), 'busy');
    assert.equal((await t.call(ana, 'POST', '/reports', { userId:bia.id, reason:'curto' })).statusCode, 201);
    assert.equal((await t.call(ana, 'POST', '/reports', { userId:bia.id, reason:'oi' })).statusCode, 400);
    assert.equal((await t.call(ana, 'GET', '/admin/reports')).statusCode, 403);
    assert.equal((await t.call(t.admin, 'GET', '/admin/reports')).json().reports[0].reported, 'Bia');
  } finally { await t.close(); }
});

test('chamada atendida e abandonada (sala vazia no LiveKit) é encerrada sozinha', async () => {
  const realNow = Date.now; let offset = 0;
  Date.now = () => realNow() + offset;
  const t = await setup();
  try {
    const ana = await t.register('Ana'), bia = await t.register('Bia');
    await t.call(ana, 'POST', '/friends', { userId:bia.id }); await t.call(bia, 'POST', '/friends/' + ana.id + '/accept', {});
    const { call } = (await t.call(ana, 'POST', '/calls', { userId:bia.id, video:false })).json();
    await t.call(bia, 'POST', '/calls/' + call.id + '/accept', {});
    const state = async () => { await t.call(ana, 'GET', '/calls'); await new Promise(resolve => setImmediate(resolve)); return (await t.call(ana, 'GET', '/calls')).json().calls[0]?.state; };
    assert.equal(await state(), 'active', 'logo depois de atender continua ativa');
    offset = 25000; assert.equal(await state(), 'active', 'uma verificação vazia não basta');
    offset = 50000; assert.equal(await state(), 'ended', 'duas verificações vazias encerram');
  } finally { Date.now = realNow; await t.close(); }
});
