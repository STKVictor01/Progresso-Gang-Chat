import { registerLinkPreviews } from './link-preview.js';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { createHash, randomUUID } from 'node:crypto';
import { sqliteDatabase, postgresDatabase } from './database.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import sharp from 'sharp';
import { installAccounts } from './accounts.js';
import { normalizeSoundboardWav, validSoundboardWav } from './soundboard-audio.js';
import { createActivityLog } from './activity-log.js';
import { installMusic } from './music.js';
import { createMediaCache } from './media-cache.js';
import { createPinStore, MAX_PINS_PER_CHANNEL } from './pins.js';
import { installConnections, isDm } from './connections.js';

export const VOICE_CHANNELS = [{ id: 'geral', name: 'Geral' }, { id: 'jogatina', name: 'Jogatina' }];
export const MESSAGE_CHANNELS = ['general', 'voice:geral', 'voice:jogatina'];
export const HEALTH_VERSION = 34;
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_GENERAL_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_PIXELS = 20_000_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const validName = name => typeof name === 'string' && name.trim().length >= 2 && name.trim().length <= 32;
// Cores muito escuras somem no fundo do chat: exige contraste mínimo de 3:1 com o fundo.
export function readableNameColor(value) {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) return false;
  const [r,g,b] = [1,3,5].map(index => parseInt(value.slice(index,index+2),16)/255).map(c => c <= 0.03928 ? c/12.92 : ((c+0.055)/1.055)**2.4);
  return 0.2126*r + 0.7152*g + 0.0722*b >= 0.13;
}
// Aparência do perfil: três cores #rrggbb (principal, secundária, destaque) e o recorte do banner.
const HEX_COLOR = /^#[0-9a-f]{6}$/;
export function parseColorTriple(value) {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(color => typeof color === 'string' && HEX_COLOR.test(color.toLowerCase()))) return null;
  return value.map(color => color.toLowerCase()).join(' ');
}
const storedTriple = value => typeof value === 'string' && /^#[0-9a-f]{6} #[0-9a-f]{6} #[0-9a-f]{6}$/.test(value) ? value.split(' ') : null;
export function parseBannerCrop(value) {
  if (!value || typeof value !== 'object') return null;
  const {x,y,zoom} = value;
  if (![x,y,zoom].every(Number.isInteger) || x < 0 || x > 100 || y < 0 || y > 100 || zoom < 100 || zoom > 300) return null;
  return x+' '+y+' '+zoom;
}
const storedCrop = value => { const [x,y,zoom] = typeof value === 'string' ? value.split(' ').map(Number) : []; return parseBannerCrop({x,y,zoom}) ? {x,y,zoom} : {x:50,y:50,zoom:100}; };
function imageSignature(buffer) {
  if (buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'png';
  if (buffer[0]===255 && buffer[1]===216 && buffer[2]===255) return 'jpeg';
  if (['GIF87a','GIF89a'].includes(buffer.subarray(0,6).toString('ascii'))) return 'gif';
  if (buffer.subarray(0,4).toString('ascii')==='RIFF' && buffer.subarray(8,12).toString('ascii')==='WEBP') return 'webp';
  return null;
}
function uploadName(value) {
  let name='';try { name=decodeURIComponent(typeof value==='string'?value:''); } catch { return 'arquivo'; }
  return name.replace(/[\x00-\x1f\x7f/\\]/g,'').trim().slice(0,150) || 'arquivo';
}
function dispositionName(name) {
  return encodeURIComponent(name).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase());
}
// Rich messages share the existing text column, as do GIPHY messages. The API
// always exposes the original text, including for quotes and idempotent retries.
const cardPrefix = '[[pg:link-card:v1]]\n', literalPrefix = '[[pg:literal:v1]]\n';
function storeText(text, card) {
  if (card) return cardPrefix + text;
  return text.startsWith(cardPrefix) || text.startsWith(literalPrefix) ? literalPrefix + text : text;
}
function readText(text) {
  if (text.startsWith(cardPrefix)) return {text:text.slice(cardPrefix.length),linkPreview:true};
  return {text:text.startsWith(literalPrefix) ? text.slice(literalPrefix.length) : text};
}

export async function createApp({ dbPath, databaseUrl, certificatePath, schema, apiKey, apiSecret, serverUrl, internalServerUrl = serverUrl, logger = true, activityLogPath, pinsPath, maxMediaStorageBytes = 512 * 1024 * 1024, ownerSetupToken, ownerSetupExpiresAt, secureCookies = true, allowedOrigins = ['http://localhost:5173', 'https://' + new URL(serverUrl).hostname], trustProxy = false, requireExistingOwner = false, musicMaxRooms = Infinity, authProvider, onOwnerReady, startupCleanup = true, gifApiKey, roomService = new RoomServiceClient(internalServerUrl.replace(/^ws/, 'http'), apiKey, apiSecret, { requestTimeout: 3 }) }) {
  if (!databaseUrl && dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = databaseUrl ? postgresDatabase(databaseUrl,certificatePath,schema) : sqliteDatabase(dbPath);
  if(requireExistingOwner) {
    try {if(db.kind!=='postgres' || !(await db.prepare('SELECT id FROM users WHERE is_owner=1').get()))throw Error('Produção exige o banco existente com a conta proprietária.');}
    catch(error){await db.close();throw error;}
  }
  if (db.kind==='sqlite') {
  (await db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, text TEXT NOT NULL, timestamp INTEGER NOT NULL
    );`));
  if (!(await db.prepare('PRAGMA table_info(messages)').all()).some(column=>column.name==='channel')) (await db.exec("ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'general'"));
  (await db.exec(`CREATE INDEX IF NOT EXISTS messages_channel_id ON messages(channel,id);
    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, mime TEXT NOT NULL,
      width INTEGER NOT NULL, height INTEGER NOT NULL, size INTEGER NOT NULL,
      animated INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_attachments (
      message_id INTEGER NOT NULL REFERENCES messages(id),
      attachment_id TEXT NOT NULL UNIQUE REFERENCES attachments(id),
      position INTEGER NOT NULL,
      PRIMARY KEY(message_id,attachment_id)
    );
    CREATE TABLE IF NOT EXISTS profiles (user_id TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT '', avatar_id TEXT REFERENCES attachments(id));
    CREATE TABLE IF NOT EXISTS soundboard (id TEXT PRIMARY KEY, channel TEXT NOT NULL, name TEXT NOT NULL, owner_id TEXT NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS user_badges (user_id TEXT NOT NULL REFERENCES users(id), badge TEXT NOT NULL CHECK(badge IN ('founder')), granted_at INTEGER NOT NULL, PRIMARY KEY(user_id,badge));`));
  }
  const mediaFields = 'a.id,a.mime,a.width,a.height,a.size,a.animated,a.filename';
  const messageMedia = db.prepare(`SELECT ${mediaFields} FROM attachments a JOIN message_attachments ma ON ma.attachment_id=a.id WHERE ma.message_id=? ORDER BY ma.position`);
  const serializeMedia = media => ({ ...media, animated: Boolean(media.animated), url: '/api/media/'+media.id, posterUrl: media.animated ? '/api/media/'+media.id+'?still=1' : undefined });
  const serializeMessage = async (message,user) => (await serializeMessages([message],user))[0];
  async function serializeMessages(messages,user) {
    if (!messages.length) return [];
    const ids=messages.map(message=>message.id), placeholders=ids.map(()=>'?').join(',');
    const media=await db.prepare(`SELECT ma.message_id,${mediaFields} FROM attachments a JOIN message_attachments ma ON ma.attachment_id=a.id WHERE ma.message_id IN (${placeholders}) ORDER BY ma.message_id,ma.position`).all(...ids);
    const grouped=new Map();
    for(const item of media){const {message_id,...data}=item;if(!grouped.has(message_id))grouped.set(message_id,[]);grouped.get(message_id).push(serializeMedia(data));}
    const replyIds=[...new Set(messages.map(message=>message.reply_to_id).filter(id=>id!=null))];
    const replies=replyIds.length?await db.prepare(`SELECT id,name,text,user_id,deleted_at FROM messages WHERE id IN (${replyIds.map(()=>'?').join(',')})`).all(...replyIds):[];
    const byId=new Map(replies.map(reply=>[reply.id,reply]));
    const edited=edits?new Map((await db.prepare(`SELECT id,edited_at FROM messages WHERE id IN (${placeholders}) AND edited_at IS NOT NULL`).all(...ids)).map(row=>[row.id,Number(row.edited_at)])):new Map();
    return messages.map(message=>{const reply=byId.get(message.reply_to_id);return {...message,...readText(message.text),editedAt:edited.get(message.id)??null,canEdit:edits&&message.user_id===user.id,reply:reply?(reply.deleted_at?{id:reply.id,deleted:true}:{id:reply.id,name:reply.name,text:readText(reply.text).text,user_id:reply.user_id,deleted:false}):null,canDelete:(user.role==='admin'&&!isDm(message.channel))||message.user_id===user.id,attachments:grouped.get(message.id)||[]};});
  }
  const cleanAbandoned = async () => (await db.prepare(`DELETE FROM attachments WHERE created_at < ? AND id NOT IN (SELECT attachment_id FROM message_attachments) AND id NOT IN (SELECT avatar_id FROM profiles WHERE avatar_id IS NOT NULL)${appearance ? ' AND id NOT IN (SELECT banner_id FROM profiles WHERE banner_id IS NOT NULL)' : ''}`).run(Date.now()-86400000));
  const app = Fastify({ logger, bodyLimit: 16384, trustProxy });
  const activity=createActivityLog(activityLogPath);
  const pins=createPinStore(pinsPath);
  app.addHook('onReady',async()=>activity.record('server-start'));
  app.addHook('onResponse',async(request,reply)=>{if(reply.statusCode>=500)activity.record('server-error',{route:request.routeOptions.url,status:reply.statusCode});});
  app.addHook('onClose',async()=>activity.record('server-stop'));
  app.addContentTypeParser('application/octet-stream', { parseAs:'buffer', bodyLimit:MAX_GENERAL_UPLOAD_BYTES }, (_request,body,done)=>done(null,body));
  app.addHook('onClose', async () => db.close());
  await app.register(cors, { origin: allowedOrigins });
  const accounts = await installAccounts(app,db,{ownerSetupToken,ownerSetupExpiresAt,secureCookies,allowedOrigins,onOwnerReady,recordEvent:activity.record,authProvider,startupCleanup});
  installMusic(app, {accounts, roomService, apiKey, apiSecret, serverUrl:internalServerUrl, maxConcurrentRooms:musicMaxRooms});
  if (db.kind==='sqlite') {
  const columns = (await db.prepare('PRAGMA table_info(messages)').all());
  if (!columns.some(c=>c.name==='user_id')) (await db.exec('ALTER TABLE messages ADD COLUMN user_id TEXT REFERENCES users(id)'));
  if (!columns.some(c=>c.name==='deleted_at')) (await db.exec('ALTER TABLE messages ADD COLUMN deleted_at INTEGER'));
  if (!columns.some(c=>c.name==='reply_to_id')) (await db.exec('ALTER TABLE messages ADD COLUMN reply_to_id INTEGER REFERENCES messages(id)'));
  await db.exec('CREATE INDEX IF NOT EXISTS messages_reply_to_id_idx ON messages(reply_to_id)');
  if (!(await db.prepare('PRAGMA table_info(attachments)').all()).some(c=>c.name==='owner_id')) (await db.exec('ALTER TABLE attachments ADD COLUMN owner_id TEXT REFERENCES users(id)'));
  if (!(await db.prepare('PRAGMA table_info(attachments)').all()).some(c=>c.name==='filename')) (await db.exec("ALTER TABLE attachments ADD COLUMN filename TEXT NOT NULL DEFAULT ''"));
  (await db.exec(`CREATE TABLE IF NOT EXISTS message_events (seq INTEGER PRIMARY KEY AUTOINCREMENT,message_id INTEGER NOT NULL,channel TEXT NOT NULL,kind TEXT NOT NULL,UNIQUE(message_id,kind));
    CREATE INDEX IF NOT EXISTS message_events_channel_seq ON message_events(channel,seq);
    INSERT OR IGNORE INTO message_events(message_id,channel,kind) SELECT id,channel,'created' FROM messages;`));
  const profileColumns=(await db.prepare('PRAGMA table_info(profiles)').all()).map(c=>c.name);
  if (!profileColumns.includes('name_color')) (await db.exec('ALTER TABLE profiles ADD COLUMN name_color TEXT'));
  if (!profileColumns.includes('status_text')) (await db.exec("ALTER TABLE profiles ADD COLUMN status_text TEXT NOT NULL DEFAULT ''"));
  if (!profileColumns.includes('banner_id')) await db.exec('ALTER TABLE profiles ADD COLUMN banner_id TEXT REFERENCES attachments(id)');
  if (!profileColumns.includes('banner_crop')) await db.exec('ALTER TABLE profiles ADD COLUMN banner_crop TEXT');
  if (!profileColumns.includes('appearance_mode')) await db.exec("ALTER TABLE profiles ADD COLUMN appearance_mode TEXT NOT NULL DEFAULT 'auto' CHECK(appearance_mode IN ('auto','custom'))");
  if (!profileColumns.includes('custom_colors')) await db.exec('ALTER TABLE profiles ADD COLUMN custom_colors TEXT');
  if (!profileColumns.includes('auto_palette')) await db.exec('ALTER TABLE profiles ADD COLUMN auto_palette TEXT');
  if (!columns.some(c=>c.name==='edited_at')) await db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
  }
  // No PostgreSQL as colunas vêm da migração; até ela ser aplicada, a cor do nick e o status ficam desativados.
  const profileColumn = async name => db.kind==='sqlite' || Boolean(await db.prepare("SELECT 1 AS ok FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='profiles' AND column_name=?").get(name));
  const nameColors = await profileColumn('name_color'), statuses = await profileColumn('status_text');
  // Banner e cores do perfil, e as insígnias (como Membro Fundador), também dependem da migração.
  const appearance = (await Promise.all(['banner_id','banner_crop','appearance_mode','custom_colors','auto_palette'].map(profileColumn))).every(Boolean);
  // Edição de mensagens: a coluna edited_at vem da migração das Conexões no PostgreSQL.
  const edits = db.kind==='sqlite' || Boolean(await db.prepare("SELECT 1 AS ok FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='messages' AND column_name='edited_at'").get());
  const badges = db.kind==='sqlite' || Boolean(await db.prepare("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='user_badges'").get());
  if (startupCleanup) await cleanAbandoned();
  // The launcher compares this version to restart a backend left running from before an update.
  app.get('/health', async () => ({ status:'online', application:'progresso-gang-chat', version:HEALTH_VERSION, features:['accounts'], database:db.kind, pid:process.pid }));
  app.get('/ready', async (_request,reply) => {try {await db.prepare('SELECT 1 AS ok').get();return {ready:true};} catch {return reply.code(503).send({ready:false});}});
  app.get('/admin/logs',async()=>({events:activity.list()}));
  const entrySoundChannel='__voice_entry__';
  app.get('/soundboard', async (request,reply) => {
    const {channel}=request.query;
    if (typeof channel!=='string'||!(await accounts.voiceExists(channel))) return reply.code(400).send({error:'Canal inválido.'});
    // Os sons são compartilhados: o que for enviado em uma call aparece em todas.
    return {sounds:(await db.prepare('SELECT id,name,owner_id FROM soundboard WHERE channel<>? ORDER BY created_at,id').all(entrySoundChannel)).map(sound=>({id:sound.id,name:sound.name,canDelete:request.user.role==='admin'||sound.owner_id===request.user.id}))};
  });
  app.post('/soundboard', {bodyLimit:441044}, async (request,reply) => {
    const channel=request.headers['x-sound-channel'], encodedName=request.headers['x-sound-name'];
    let name; try { name=decodeURIComponent(encodedName || '').trim(); } catch { return reply.code(400).send({error:'Nome inválido.'}); }
    if(typeof channel!=='string'||!(await accounts.voiceExists(channel))||name.length<1||name.length>40) return reply.code(400).send({error:'Informe o nome e o canal do áudio.'});
    const b=request.body;
    if(!validSoundboardWav(b)) return reply.code(400).send({error:'Áudio inválido ou com mais de 10 segundos.'});
    const id=randomUUID();
    const saved=await db.transaction(async()=>{
      await db.lock('soundboard');
      if((await db.prepare('SELECT COUNT(*) n FROM soundboard WHERE channel<>?').get(entrySoundChannel)).n>=100)return false;
      await db.prepare('INSERT INTO soundboard VALUES(?,?,?,?,?,?)').run(id,channel,name,request.user.id,b,Date.now());return true;
    });
    if(!saved)return reply.code(409).send({error:'O soundboard já tem 100 sons. Exclua algum para adicionar outro.'});
    return reply.code(201).send({id,name,canDelete:true});
  });
  app.get('/soundboard/:id', async (request,reply) => {
    const {id}=request.params, {channel}=request.query;
    if(!UUID.test(id)||typeof channel!=='string'||!(await accounts.voiceExists(channel))) return reply.code(404).send({error:'Som não encontrado.'});
    const sound=(await db.prepare('SELECT data FROM soundboard WHERE id=? AND channel<>?').get(id,entrySoundChannel));
    if(!sound)return reply.code(404).send({error:'Som não encontrado.'});
    return reply.header('Content-Type','audio/wav').header('Content-Security-Policy',"default-src 'none'; sandbox").send(normalizeSoundboardWav(sound.data));
  });
  app.delete('/soundboard/:id', async (request,reply) => {
    const sound=(await db.prepare('SELECT owner_id FROM soundboard WHERE id=? AND channel<>?').get(request.params.id,entrySoundChannel));
    if(!sound)return reply.code(404).send({error:'Som não encontrado.'});
    if(sound.owner_id!==request.user.id&&request.user.role!=='admin')return reply.code(403).send({error:'Você só pode excluir os próprios sons.'});
    (await db.prepare('DELETE FROM soundboard WHERE id=?').run(request.params.id)); activity.record('sound-delete',{actor:request.user.username});return {ok:true};
  });
  // Sons pessoais usam uma partição reservada dos sons já protegidos no banco.
  app.get('/voice-entry', async request => ({configured:Boolean(await db.prepare('SELECT id FROM soundboard WHERE channel=? AND owner_id=?').get(entrySoundChannel,request.user.id))}));
  app.put('/voice-entry', {bodyLimit:441044,config:{rateLimit:{max:12,timeWindow:'1 minute'}}}, async (request,reply) => {
    if(!validSoundboardWav(request.body)) return reply.code(400).send({error:'Áudio inválido ou com mais de 10 segundos.'});
    await db.transaction(async()=>{
      await db.lock('voice-entry:'+request.user.id);
      await db.prepare('DELETE FROM soundboard WHERE channel=? AND owner_id=?').run(entrySoundChannel,request.user.id);
      await db.prepare('INSERT INTO soundboard VALUES(?,?,?,?,?,?)').run(randomUUID(),entrySoundChannel,'Entrada',request.user.id,request.body,Date.now());
    });
    return {configured:true};
  });
  app.delete('/voice-entry', async request => {
    await db.transaction(async()=>{await db.lock('voice-entry:'+request.user.id);await db.prepare('DELETE FROM soundboard WHERE channel=? AND owner_id=?').run(entrySoundChannel,request.user.id);});
    return {configured:false};
  });
  app.get('/voice-entry/:userId', async (request,reply) => {
    if(!UUID.test(request.params.userId)) return reply.code(404).send({error:'Som não encontrado.'});
    const sound=await db.prepare('SELECT data FROM soundboard WHERE channel=? AND owner_id=?').get(entrySoundChannel,request.params.userId);
    if(!sound)return reply.code(404).send({error:'Som não encontrado.'});
    return reply.header('Content-Type','audio/wav').header('Content-Security-Policy',"default-src 'none'; sandbox").send(normalizeSoundboardWav(sound.data));
  });
  app.post('/token', {config:{rateLimit:{max:30,timeWindow:'1 minute'}}}, async (request,reply) => {
    const {room='geral'}=request.body??{};
    if(typeof room!=='string'||!(await accounts.voiceExists(room))) return reply.code(400).send({error:'Canal de voz inválido.'});
    const token=new AccessToken(apiKey,apiSecret,{identity:request.user.id+':'+randomUUID(),name:request.user.username,metadata:JSON.stringify({userId:request.user.id}),ttl:'10m'});
    token.addGrant({roomJoin:true,room,canPublish:true,canSubscribe:true});
    return {token:await token.toJwt(),serverUrl,room};
  });
  let generalUploadBusy=false;
  app.post('/uploads', {bodyLimit:MAX_GENERAL_UPLOAD_BYTES,config:{rateLimit:{max:30,timeWindow:'1 minute'}},onRequest:async(request,reply)=>{
    if(generalUploadBusy)return reply.code(429).send({error:'Aguarde o envio em andamento e tente novamente.'});
    generalUploadBusy=true;reply.raw.once('close',()=>{generalUploadBusy=false;});
  }}, async (request,reply) => {
    const id=request.headers['x-upload-id'];
    const buffer=request.body;
    if(typeof id!=='string'||!UUID.test(id)||!Buffer.isBuffer(buffer)||!buffer.length) return reply.code(400).send({error:'Selecione uma imagem ou GIF válido.'});
    const uploadChannel=request.headers['x-upload-channel'];
    if(uploadChannel && (typeof uploadChannel !== 'string' || !(await conversationAccess(uploadChannel,request.user,{write:true})).ok)) return reply.code(400).send({error:'Canal inválido.'});
    const limit=uploadChannel?MAX_GENERAL_UPLOAD_BYTES:MAX_UPLOAD_BYTES;
    if(buffer.length>limit)return reply.code(413).send({error:`A imagem deve ter até ${limit===MAX_GENERAL_UPLOAD_BYTES?100:8} MB.`});
    const result=await storeMedia({id,buffer,user:request.user,limit,general:Boolean(uploadChannel),filename:uploadName(request.headers['x-upload-name'])});
    return result.error?reply.code(result.status).send({error:result.error}):reply.code(result.status).send(serializeMedia(result.media));
  });
  // Valida, normaliza e guarda um anexo do usuário. Usado pelos envios e pelos GIFs da biblioteca.
  async function storeMedia({id,buffer,user,limit,general,filename}) {
    const format=imageSignature(buffer);
    if(!format&&!general) return {status:415,error:'Use PNG, JPG, WebP ou GIF. Outros arquivos não são aceitos neste canal.'};
    const requestHash=createHash('sha256').update(buffer).digest('hex');
    const previous=(await db.prepare(`SELECT ${mediaFields},a.request_hash FROM attachments a WHERE id=? AND owner_id=?`).get(id,user.id));
    if(previous){
      if(previous.request_hash!==requestHash) return {status:409,error:'Esse identificador já pertence a outro arquivo.'};
      const {request_hash,...metadata}=previous;return {status:200,media:metadata};
    }
    let normalized=buffer, metadata={width:0,height:0,pages:1};
    if(format)try{
      const input=sharp(buffer,{animated:true,failOn:'error',limitInputPixels:MAX_PIXELS});
      metadata=await input.metadata();
      const height=metadata.pageHeight||metadata.height;
      if(metadata.format!==format||!metadata.width||!height||(metadata.pages||1)>200||metadata.width*height*(metadata.pages||1)>MAX_PIXELS) return {status:413,error:'Essa imagem ou animação é grande demais. Envie uma versão menor.'};
      const animation={loop:metadata.loop,delay:metadata.delay};
      const pipeline=format==='jpeg'?input.rotate().jpeg({quality:90}):format==='png'?input.png():format==='gif'?input.gif(animation):input.webp({quality:90,...animation});
      normalized=await pipeline.toBuffer();
      metadata=await sharp(normalized,{animated:true,limitInputPixels:MAX_PIXELS}).metadata();
    }catch{return {status:415,error:'Não foi possível ler essa imagem. O arquivo pode estar incompleto ou inválido.'};}
    if(normalized.length>limit) return {status:413,error:`A imagem processada excede ${limit===MAX_GENERAL_UPLOAD_BYTES?100:8} MB. Envie uma versão menor.`};
    await cleanAbandoned();
    const media={id,mime:format?'image/'+format:'application/octet-stream',width:metadata.width,height:metadata.pageHeight||metadata.height,size:normalized.length,animated:(metadata.pages||1)>1,filename};
    return db.transaction(async()=>{
      await db.lock('attachments');
      const raced=await db.prepare(`SELECT ${mediaFields},a.request_hash FROM attachments a WHERE id=? AND owner_id=?`).get(id,user.id);
      if(raced){if(raced.request_hash!==requestHash)return {status:409,error:'Identificador de arquivo já utilizado.'};const{request_hash,...meta}=raced;return {status:200,media:meta};}
      const used=Number((await db.prepare('SELECT COALESCE(SUM(size),0) AS bytes FROM attachments').get()).bytes);
      if(used+normalized.length>maxMediaStorageBytes)return {status:507,error:'O espaço reservado para imagens neste servidor está cheio. Avise o responsável pelo PC.'};
      if(await db.prepare('SELECT id FROM attachments WHERE id=?').get(id))return {status:409,error:'Identificador de arquivo já utilizado.'};
      await db.prepare('INSERT INTO attachments(id,request_hash,mime,width,height,size,animated,data,created_at,owner_id,filename) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,requestHash,media.mime,media.width,media.height,media.size,Number(media.animated),normalized,Date.now(),user.id,media.filename);
      return {status:201,media};
    });
  }
  // A chave de integracao web e fornecida somente a contas autenticadas; o navegador fala diretamente com o GIPHY.
  registerLinkPreviews(app);
  app.get('/gifs/config', {config:{rateLimit:{max:60,timeWindow:'1 minute'}}}, async (_request,reply) => {
    reply.header('Cache-Control','no-store');
    if(!gifApiKey)return reply.code(503).send({error:'A biblioteca de GIFs ainda não foi configurada no servidor.'});
    return {apiKey:gifApiKey};
  });
  let largeDownloads=0;
  const mediaCache=createMediaCache();
  const mediaReads=new Map();
  app.get('/media/:id', async (request,reply) => {
    const {id}=request.params;
    if(!UUID.test(id)) return reply.code(404).send({error:'Imagem não encontrada.'});
    const filter='a.id=? AND (EXISTS (SELECT 1 FROM message_attachments ma WHERE ma.attachment_id=a.id) OR EXISTS (SELECT 1 FROM profiles p WHERE p.avatar_id=a.id'+(appearance?' OR p.banner_id=a.id':'')+'))';
    const media=await db.prepare('SELECT a.mime,a.animated,a.filename,a.size,a.request_hash,a.created_at,(SELECT m.channel FROM message_attachments ma JOIN messages m ON m.id=ma.message_id WHERE ma.attachment_id=a.id LIMIT 1) AS channel FROM attachments a WHERE '+filter).get(id);
    if(!media)return reply.code(404).send({error:'Imagem não encontrada.'});
    if(isDm(media.channel)&&!(await connections.dmAccess(media.channel,request.user)).ok)return reply.code(404).send({error:'Imagem não encontrada.'});
    if(media.size>MAX_UPLOAD_BYTES){
      if(largeDownloads>=2)return reply.code(429).send({error:'Muitos downloads em andamento. Tente novamente em instantes.'});
      largeDownloads++;reply.raw.once('close',()=>{largeDownloads--;});
    }
    const cacheable=media.size<=MAX_UPLOAD_BYTES;
    const cacheKey=id+':'+media.created_at+':'+media.request_hash;
    const variant=request.query.thumb==='1' && media.mime.startsWith('image/') ? 'thumb' : request.query.still==='1' && media.animated ? 'still' : 'original';
    const variantKey=cacheKey+':'+variant;
    const mime=variant==='thumb'?'image/webp':variant==='still'?'image/png':media.mime;
    let body=cacheable ? mediaCache.get(variantKey) : undefined;
    if(!body){
      body=cacheable ? mediaCache.get(cacheKey+':original') : undefined;
      if(!body){
        let pending=cacheable ? mediaReads.get(cacheKey) : undefined;
        if(!pending){
          pending=db.prepare('SELECT a.data FROM attachments a WHERE '+filter+' AND a.request_hash=? AND a.created_at=?').get(id,media.request_hash,media.created_at);
          if(cacheable && mediaReads.size<256)mediaReads.set(cacheKey,pending);
        }
        let result;
        try{result=await pending;}finally{if(mediaReads.get(cacheKey)===pending)mediaReads.delete(cacheKey);}
        if(!result)return reply.code(404).send({error:'Imagem não encontrada.'});
        body=Buffer.isBuffer(result.data) ? result.data : Buffer.from(result.data);
        if(cacheable)mediaCache.set(cacheKey+':original',body);
      }
      if(variant==='thumb')body=await sharp(body,{limitInputPixels:MAX_PIXELS}).resize({width:340,height:120,fit:'inside',withoutEnlargement:true}).webp({quality:75}).toBuffer();
      else if(variant==='still')body=await sharp(body,{limitInputPixels:MAX_PIXELS}).png().toBuffer();
      if(cacheable && variant!=='original')mediaCache.set(variantKey,body);
    }
    const extension=mime==='image/jpeg'?'jpg':mime.split('/')[1];
    const disposition=mime.startsWith('image/')?`inline; filename="imagem.${extension}"`:`attachment; filename="arquivo"; filename*=UTF-8''${dispositionName(media.filename || 'arquivo')}`;
    return reply.header('Content-Type',mime).header('X-Content-Type-Options','nosniff').header('Content-Security-Policy',"default-src 'none'; sandbox").header('Content-Disposition',disposition).header('Cache-Control','no-store').send(body);
  });
  const online = new Map(), idle = new Set();
  const connections = await installConnections(app,{db,activity,online,idle,roomService,apiKey,apiSecret,serverUrl,readText});
  // Canais do servidor valem para todos os membros; conversas privadas, só para os dois participantes
  // (a permissão de administrador não dá acesso a elas).
  async function conversationAccess(channel,user,{write=false,cached=false}={}) {
    if(isDm(channel))return connections.dmAccess(channel,user,{write});
    const exists=cached?await accounts.conversationExistsCached(channel):await accounts.conversationExists(channel);
    return exists?{ok:true}:{ok:false,status:400,error:'Conversa inválida.'};
  }
  // O log administrativo não mostra com quem cada pessoa conversa no privado.
  const logChannel=channel=>isDm(channel)?'conversa privada':channel;
  let voiceSnapshot, voiceSnapshotAt = 0, voiceRequest, lastVoiceMembers;
  async function getVoicePresence() {
    const voiceChannels = await db.prepare("SELECT id,name FROM channels WHERE kind='voice'").all();
    const channelIds = voiceChannels.map(channel=>channel.id);
      if (!voiceSnapshot || Date.now()-voiceSnapshotAt > 3000) {
        voiceRequest ??= (async () => {
          const rooms = channelIds.length ? await roomService.listRooms(channelIds) : [];
          const entries = await Promise.all(rooms.filter(room=>channelIds.includes(room.name)).map(async room=>[room.name,(await roomService.listParticipants(room.name)).map(participant=>participant.identity.split(':')[0])]));
          voiceSnapshot = Object.fromEntries(entries); voiceSnapshotAt = Date.now();
        })().finally(()=>{voiceRequest=undefined;});
        await voiceRequest;
      }
      const users = new Map((await db.prepare('SELECT id,username FROM users WHERE active=1').all()).map(user=>[user.id,user.username]));
      const channels=Object.fromEntries(channelIds.map(id=>[id,[...new Set((voiceSnapshot[id] || []).filter(userId=>users.has(userId)))]]));
      const current=new Map(voiceChannels.flatMap(channel=>channels[channel.id].map(id=>[channel.id+':'+id,{actor:users.get(id),channel:channel.name}])));
      if(lastVoiceMembers){for(const [key,person] of current)if(!lastVoiceMembers.has(key))activity.record('voice-join',person);for(const [key,person] of lastVoiceMembers)if(!current.has(key))activity.record('voice-leave',person);}
      lastVoiceMembers=current;
      return {channels};
  }
  app.post('/admin/voice/:room/kick', async (request,reply) => {
    const {room}=request.params, {userId}=request.body ?? {};
    if(typeof room!=='string' || !(await accounts.voiceExists(room)) || typeof userId!=='string' || !UUID.test(userId)) return reply.code(400).send({error:'Canal ou participante inválido.'});
    if(userId===request.user.id) return reply.code(403).send({error:'Você não pode remover a própria conta da call.'});
    let participants;
    try { participants=await roomService.listParticipants(room); }
    catch { return reply.code(503).send({error:'Não foi possível consultar a call. Tente novamente.'}); }
    const targets=participants.filter(participant=>{
      const parts=participant.identity.split(':');
      return parts.length===2 && parts[0]===userId && UUID.test(parts[1]);
    });
    if(!targets.length) return reply.code(404).send({error:'A pessoa não está mais nesta call.'});
    const results=await Promise.allSettled(targets.map(target=>roomService.removeParticipant(room,target.identity)));
    if(results.some(result=>result.status==='fulfilled')) {
      if(voiceRequest) await voiceRequest.catch(()=>{});
      voiceSnapshotAt=0;
      activity.record('voice-remove',{actor:request.user.username,channel:'voice:'+room});
    }
    if(results.some(result=>result.status==='rejected')) return reply.code(503).send({error:'Não foi possível remover todas as conexões. Tente novamente.'});
    return {ok:true};
  });
  app.get('/voice-presence', async (_request,reply) => {
    reply.header('Cache-Control','no-store');
    try { return await getVoicePresence(); }
    catch { return reply.code(503).send({error:'Não foi possível consultar os canais de voz.'}); }
  });
  if(activityLogPath){let timer;app.addHook('onReady',async()=>{void getVoicePresence().catch(()=>{});timer=setInterval(()=>void getVoicePresence().catch(()=>{}),5000);timer.unref();});app.addHook('onClose',async()=>clearInterval(timer));}
  app.get('/presence', async request => {
    const now = Date.now();
    online.set(request.user.id, now);
    if (request.query.idle === '1') idle.add(request.user.id); else idle.delete(request.user.id);
    for (const [id, seen] of online) if (now-seen > 45000) { online.delete(id); idle.delete(id); }
    const rows = (await db.prepare(`SELECT u.id,u.username,u.active,u.created_at,p.description,p.avatar_id${nameColors?',p.name_color':''}${statuses?',p.status_text':''}${appearance?',p.banner_id,p.banner_crop,p.appearance_mode,p.custom_colors,p.auto_palette':''}${accounts.authCreatedAt?',l.auth_created_at':''} FROM users u LEFT JOIN profiles p ON p.user_id=u.id${accounts.authCreatedAt?' LEFT JOIN auth_links l ON l.user_id=u.id':''}`).all());
    const granted = new Map();
    if (badges) for (const row of await db.prepare('SELECT user_id,badge FROM user_badges ORDER BY granted_at').all()) granted.set(row.user_id,[...(granted.get(row.user_id) ?? []),row.badge]);
    const serializeProfile = user => ({ id:user.id, name:user.username, description:user.description || '', avatarUrl:user.avatar_id ? '/api/media/'+user.avatar_id : null, nameColor:readableNameColor(user.name_color) ? user.name_color : null, status:user.status_text || '',
      bannerUrl:user.banner_id ? '/api/media/'+user.banner_id : null, bannerCrop:storedCrop(user.banner_crop), appearanceMode:user.appearance_mode==='custom' ? 'custom' : 'auto', customColors:storedTriple(user.custom_colors), autoPalette:storedTriple(user.auto_palette),
      badges:granted.get(user.id) ?? [], memberSince:Number(accounts.usesSupabase ? user.auth_created_at : user.created_at) || null, active:Boolean(user.active) });
    return { users: rows.filter(user => user.active && online.has(user.id)).map(serializeProfile), profiles: rows.map(serializeProfile), nameColors, statuses, appearance, badgesEnabled:badges };
  });
  app.patch('/profile', async (request,reply) => {
    const {description,avatarId,nameColor,status,bannerId,bannerCrop,appearanceMode,customColors,autoPalette} = request.body ?? {};
    if (typeof description !== 'string' || description.length > 200 || !(avatarId === null || typeof avatarId === 'string' && UUID.test(avatarId))) return reply.code(400).send({error:'Descrição ou imagem inválida.'});
    if (!(nameColor === undefined || nameColor === null || readableNameColor(nameColor))) return reply.code(400).send({error:'Escolha uma cor no formato #RRGGBB e clara o bastante para ler no fundo escuro.'});
    if (nameColor && !nameColors) return reply.code(503).send({error:'A cor do nick ainda não foi ativada no servidor.'});
    if (!(status === undefined || typeof status === 'string' && status.trim().length <= 60 && !/[ -]/.test(status))) return reply.code(400).send({error:'O status pode ter até 60 caracteres, em uma linha.'});
    if (status?.trim() && !statuses) return reply.code(503).send({error:'O status personalizado ainda não foi ativado no servidor.'});
    const appearanceSent = [bannerId,bannerCrop,appearanceMode,customColors,autoPalette].some(value => value !== undefined);
    if (appearanceSent && !appearance) return reply.code(503).send({error:'O banner e as cores do perfil ainda não foram ativados no servidor.'});
    if (!(bannerId === undefined || bannerId === null || typeof bannerId === 'string' && UUID.test(bannerId))) return reply.code(400).send({error:'Banner inválido.'});
    if (!(bannerCrop === undefined || parseBannerCrop(bannerCrop))) return reply.code(400).send({error:'Posição do banner inválida.'});
    if (!(appearanceMode === undefined || ['auto','custom'].includes(appearanceMode))) return reply.code(400).send({error:'Modo de cores inválido.'});
    if (!(customColors === undefined || customColors === null || parseColorTriple(customColors))) return reply.code(400).send({error:'Use cores no formato #RRGGBB.'});
    if (!(autoPalette === undefined || autoPalette === null || parseColorTriple(autoPalette))) return reply.code(400).send({error:'Paleta do banner inválida.'});
    if (bannerId && !(await db.prepare("SELECT id FROM attachments WHERE id=? AND owner_id=? AND size<=? AND mime LIKE 'image/%' AND id NOT IN (SELECT attachment_id FROM message_attachments)").get(bannerId,request.user.id,MAX_UPLOAD_BYTES))) return reply.code(400).send({error:'Envie o banner novamente. Ele pode ter até 8 MB.'});
    if (avatarId && !(await db.prepare("SELECT id FROM attachments WHERE id=? AND owner_id=? AND size<=? AND mime LIKE 'image/%' AND id NOT IN (SELECT attachment_id FROM message_attachments)").get(avatarId,request.user.id,MAX_UPLOAD_BYTES))) return reply.code(400).send({error:'Envie sua imagem novamente. Fotos de perfil têm limite de 8 MB.'});
    // Clientes antigos não enviam a cor nem o status; nesse caso eles são mantidos.
    const fields = { description:description.trim(), avatar_id:avatarId };
    if (nameColors && nameColor !== undefined) fields.name_color = nameColor ? nameColor.toLowerCase() : null;
    if (statuses && status !== undefined) fields.status_text = status.trim();
    if (bannerId !== undefined) fields.banner_id = bannerId;
    if (bannerCrop !== undefined) fields.banner_crop = parseBannerCrop(bannerCrop);
    if (appearanceMode !== undefined) fields.appearance_mode = appearanceMode;
    if (customColors !== undefined) fields.custom_colors = customColors && parseColorTriple(customColors);
    if (autoPalette !== undefined) fields.auto_palette = autoPalette && parseColorTriple(autoPalette);
    const columns = Object.keys(fields);
    (await db.prepare(`INSERT INTO profiles(user_id,${columns.join(',')}) VALUES(?${',?'.repeat(columns.length)}) ON CONFLICT(user_id) DO UPDATE SET ${columns.map(column=>column+'=excluded.'+column).join(',')}`).run(request.user.id,...Object.values(fields)));
    return {ok:true};
  });
  app.put('/admin/users/:id/badges/:badge', async (request,reply) => {
    if (!badges) return reply.code(503).send({error:'As insígnias ainda não foram ativadas no servidor.'});
    if (request.params.badge !== 'founder' || !(await db.prepare('SELECT id FROM users WHERE id=?').get(request.params.id))) return reply.code(404).send({error:'Conta ou insígnia não encontrada.'});
    await db.transaction(async()=>{await db.lock('founder:'+request.params.id);await db.prepare('INSERT INTO user_badges(user_id,badge,granted_at) VALUES(?,?,?) ON CONFLICT(user_id,badge) DO NOTHING').run(request.params.id,'founder',Date.now());if(accounts.founderChecked)await db.prepare('UPDATE auth_links SET founder_checked=1 WHERE user_id=?').run(request.params.id);});
    activity.record('user-update',{actor:request.user.username});
    return {ok:true};
  });
  app.delete('/admin/users/:id/badges/:badge', async (request,reply) => {
    if (!badges) return reply.code(503).send({error:'As insígnias ainda não foram ativadas no servidor.'});
    if (request.params.badge !== 'founder') return reply.code(404).send({error:'Insígnia não encontrada.'});
    await db.transaction(async()=>{await db.lock('founder:'+request.params.id);await db.prepare('DELETE FROM user_badges WHERE user_id=? AND badge=?').run(request.params.id,'founder');if(accounts.founderChecked)await db.prepare('UPDATE auth_links SET founder_checked=1 WHERE user_id=?').run(request.params.id);});
    activity.record('user-update',{actor:request.user.username});
    return {ok:true};
  });
  // Último evento de cada conversa em memória. A maior parte das consultas periódicas (chat a cada 2 s,
  // menções a cada 6 s) não tem novidade: com o cursor em dia, a resposta sai sem consultar o banco.
  // Enviar ou excluir mensagem invalida na hora; o limite de 10 s cobre gravações feitas fora deste processo.
  const latestEvents=new Map();let eventGeneration=0;
  async function latestEvent(channel) {
    const cached=latestEvents.get(channel);
    if(cached&&Date.now()-cached.at<10000)return cached.seq;
    const generation=eventGeneration;
    const seq=Number((await db.prepare('SELECT COALESCE(MAX(seq),0) AS cursor FROM message_events WHERE channel=?').get(channel)).cursor);
    // Uma gravação no meio da consulta deixa o valor velho: nesse caso não guarda.
    if(generation===eventGeneration){if(latestEvents.size>500)latestEvents.clear();latestEvents.set(channel,{seq,at:Date.now()});}
    return seq;
  }
  const eventsChanged=channel=>{eventGeneration++;latestEvents.delete(channel);};
  app.get('/messages', async (request,reply) => {
    reply.header('Cache-Control','no-store');
    const {after,before,since,channel='general'}=request.query;
    const access=await conversationAccess(channel,request.user,{cached:true});
    if(!access.ok)return reply.code(access.status).send({error:access.error});
    const typing=isDm(channel)?connections.typingIn(channel,request.user.id):undefined;
    if(since!==undefined&&(!/^\d+$/.test(since)||!Number.isSafeInteger(Number(since))))return reply.code(400).send({error:'Página inválida.'});
    const eventCursor=await latestEvent(channel);
    if(since!==undefined){
      if(Number(since)>=eventCursor)return {messages:[],deletedIds:[],cursor:eventCursor,typing};
      const events=(await db.prepare('SELECT * FROM message_events WHERE channel=? AND seq>? ORDER BY seq LIMIT 200').all(channel,Number(since)));
      const ids=[...new Set(events.filter(e=>e.kind==='created'||e.kind==='edited').map(e=>e.message_id))];
      const rows=ids.length?await db.prepare(`SELECT id,name,text,timestamp,channel,user_id,reply_to_id FROM messages WHERE id IN (${ids.map(()=>'?').join(',')}) AND deleted_at IS NULL`).all(...ids):[];
      const lookup=new Map(rows.map(row=>[row.id,row]));
      return {messages:await serializeMessages(ids.map(id=>lookup.get(id)).filter(Boolean),request.user),deletedIds:events.filter(e=>e.kind==='deleted').map(e=>e.message_id),cursor:events.length?events.at(-1).seq:eventCursor,typing};
    }
    if((after!==undefined&&!/^\d+$/.test(after))||(before!==undefined&&!/^\d+$/.test(before))||(after!==undefined&&before!==undefined)) return reply.code(400).send({error:'Página de mensagens inválida.'});
    const cursor=Number(after??before??0);
    if(!Number.isSafeInteger(cursor))return reply.code(400).send({error:'Página de mensagens inválida.'});
    if(after!==undefined) return {messages:await serializeMessages(await db.prepare('SELECT id,name,text,timestamp,channel,user_id,reply_to_id FROM messages WHERE channel=? AND id>? AND deleted_at IS NULL ORDER BY id ASC LIMIT 100').all(channel,cursor),request.user),cursor:eventCursor};
    const rows=before===undefined?(await db.prepare('SELECT id,name,text,timestamp,channel,user_id,reply_to_id FROM messages WHERE channel=? AND deleted_at IS NULL ORDER BY id DESC LIMIT 101').all(channel)):(await db.prepare('SELECT id,name,text,timestamp,channel,user_id,reply_to_id FROM messages WHERE channel=? AND id<? AND deleted_at IS NULL ORDER BY id DESC LIMIT 101').all(channel,cursor));
    return {messages:await serializeMessages(rows.slice(0,100).reverse(),request.user),hasMore:rows.length>100,cursor:eventCursor,typing};
  });
  app.post('/messages', async (request,reply) => {
    const {text='',clientId,channel='general',attachmentIds=[],replyTo=null,linkPreview=false}=request.body??{};
    const name=request.user.username;
    if((replyTo!==null&&(!Number.isSafeInteger(replyTo)||replyTo<=0))||typeof text!=='string'||text.trim().length>2000||typeof clientId!=='string'||!UUID.test(clientId)||typeof channel!=='string'||!Array.isArray(attachmentIds)||attachmentIds.length>4||new Set(attachmentIds).size!==attachmentIds.length||attachmentIds.some(id=>typeof id!=='string'||!UUID.test(id))||(!text.trim()&&!attachmentIds.length))return reply.code(400).send({error:'Escreva uma mensagem ou anexe até quatro imagens/GIFs.'});
    if(typeof linkPreview!=='boolean') return reply.code(400).send({error:'Formato de prévia inválido.'});
    const sendAccess=await conversationAccess(channel,request.user,{write:true});
    if(!sendAccess.ok)return reply.code(sendAccess.status===400?400:sendAccess.status).send({error:sendAccess.status===400?'Escreva uma mensagem ou anexe até quatro imagens/GIFs.':sendAccess.error});
    const storedText=storeText(text.trim(),linkPreview);
    const findPrevious=()=>db.prepare('SELECT id,name,text,timestamp,channel,user_id,deleted_at,reply_to_id FROM messages WHERE client_id=?').get(clientId);
    async function retry(previous) {
      const previousIds=(await messageMedia.all(previous.id)).map(media=>media.id);
      if(previous.user_id!==request.user.id||previous.deleted_at||previous.text!==storedText||previous.channel!==channel||(previous.reply_to_id??null)!==replyTo||JSON.stringify(previousIds)!==JSON.stringify(attachmentIds))return reply.code(409).send({error:'Identificador de mensagem já utilizado.'});
      return serializeMessage(previous,request.user);
    }
    const previous=await findPrevious();
    if(previous)return retry(previous);
    if(replyTo!==null && !(await db.prepare('SELECT id FROM messages WHERE id=? AND channel=? AND deleted_at IS NULL').get(replyTo,channel))) return reply.code(400).send({error:'A mensagem respondida não está disponível neste canal.'});
    for(const id of attachmentIds){
      const attachment=await db.prepare('SELECT id,size,mime FROM attachments WHERE id=? AND owner_id=?').get(id,request.user.id);
      if(!attachment)return reply.code(400).send({error:'Um dos anexos não foi enviado por você. Tente novamente.'});
      if((await db.prepare('SELECT user_id FROM profiles WHERE avatar_id=?'+(appearance?' OR banner_id=?':'')).get(...(appearance?[id,id]:[id]))))return reply.code(409).send({error:'Escolha outra imagem para a mensagem.'});
      if((await db.prepare('SELECT message_id FROM message_attachments WHERE attachment_id=?').get(id)))return reply.code(409).send({error:'Um dos anexos já foi publicado. Selecione o arquivo novamente.'});
    }
    const timestamp=Date.now();let messageId;
    try { await db.transaction(async()=>{
      await db.lock('channel-delete:'+channel);
      if(!(await conversationAccess(channel,request.user,{write:true})).ok){const error=new Error('Canal removido');error.code='CHANNEL_REMOVED';throw error;}
      const result=(await db.prepare('INSERT INTO messages(client_id,name,text,timestamp,channel,user_id,reply_to_id) VALUES(?,?,?,?,?,?,?)').run(clientId,name,storedText,timestamp,channel,request.user.id,replyTo));messageId=Number(result.lastInsertRowid);
      (await db.prepare("INSERT INTO message_events(message_id,channel,kind) VALUES(?,?,'created')").run(messageId,channel));
      const attach=db.prepare('INSERT INTO message_attachments(message_id,attachment_id,position) VALUES(?,?,?)');
      for (const [index,id] of attachmentIds.entries()) await attach.run(messageId,id,index);
    }); } catch(error) {
      if(error.code==='CHANNEL_REMOVED')return reply.code(409).send({error:'Este canal não está mais disponível.'});
      const raced=await findPrevious();
      if(raced)return retry(raced);
      if(error.code==='23505'||[19,1555,2067].includes(error.errcode))return reply.code(409).send({error:'Um dos anexos já foi publicado. Selecione o arquivo novamente.'});
      throw error;
    }
    eventsChanged(channel);
    if(isDm(channel))await connections.noteDmMessage(channel,messageId,timestamp);
    activity.record('message-send',{actor:request.user.username,channel:logChannel(channel)});
    return reply.code(201).send(await serializeMessage({id:messageId,name,text:storedText,timestamp,channel,user_id:request.user.id,reply_to_id:replyTo},request.user));
  });
  app.delete('/messages/:id',async(request,reply)=>{
    const id=Number(request.params.id);
    if(!Number.isSafeInteger(id))return reply.code(404).send({error:'Mensagem não encontrada.'});
    const existing=await db.prepare('SELECT channel FROM messages WHERE id=? AND deleted_at IS NULL').get(id);
    if(!existing)return reply.code(404).send({error:'Mensagem não encontrada.'});
    const result=await db.transaction(async()=>{
      await db.lock('channel-delete:'+existing.channel);
      const message=await db.prepare('SELECT * FROM messages WHERE id=? AND deleted_at IS NULL'+(db.kind==='postgres'?' FOR UPDATE':'')).get(id);
      if(!message)return 404;
      if((request.user.role!=='admin'||isDm(message.channel))&&message.user_id!==request.user.id)return 403;
      const media=(await messageMedia.all(id));
      (await db.prepare('DELETE FROM message_attachments WHERE message_id=?').run(id));
      for(const attachment of media)(await db.prepare('DELETE FROM attachments WHERE id=?').run(attachment.id));
      (await db.prepare("UPDATE messages SET text='',deleted_at=? WHERE id=?").run(Date.now(),id));
      (await db.prepare("INSERT INTO message_events(message_id,channel,kind) VALUES(?,?,'deleted')").run(id,message.channel));
      return {channel:message.channel};
    });
    if(result===404)return reply.code(404).send({error:'Mensagem não encontrada.'});
    if(result===403)return reply.code(403).send({error:'Você só pode excluir suas próprias mensagens.'});
    eventsChanged(result.channel);
    pins.remove(id);
    activity.record('message-delete',{actor:request.user.username,channel:logChannel(result.channel)});
    return {ok:true,id};
  });
  // Edição da própria mensagem. Quem está com o chat aberto recebe a versão nova na próxima verificação.
  app.patch('/messages/:id',async(request,reply)=>{
    if(!edits)return reply.code(503).send({error:'A edição de mensagens ainda não foi ativada no servidor.'});
    const id=Number(request.params.id), text=request.body?.text;
    if(!Number.isSafeInteger(id)||id<=0)return reply.code(404).send({error:'Mensagem não encontrada.'});
    if(typeof text!=='string'||text.trim().length>2000)return reply.code(400).send({error:'A mensagem pode ter até 2000 caracteres.'});
    const message=await db.prepare('SELECT id,name,text,timestamp,channel,user_id,reply_to_id FROM messages WHERE id=? AND deleted_at IS NULL').get(id);
    if(!message)return reply.code(404).send({error:'Mensagem não encontrada.'});
    if(message.user_id!==request.user.id)return reply.code(403).send({error:'Você só pode editar suas próprias mensagens.'});
    const access=await conversationAccess(message.channel,request.user,{write:true});
    if(!access.ok)return reply.code(access.status).send({error:access.error});
    if(!text.trim()&&!(await messageMedia.all(id)).length)return reply.code(400).send({error:'A mensagem não pode ficar vazia. Para apagar, use Excluir.'});
    const storedText=storeText(text.trim(),Boolean(readText(message.text).linkPreview));
    if(storedText===message.text)return serializeMessage(message,request.user);
    await db.transaction(async()=>{
      await db.prepare('UPDATE messages SET text=?,edited_at=? WHERE id=?').run(storedText,Date.now(),id);
      await db.prepare("DELETE FROM message_events WHERE message_id=? AND kind='edited'").run(id);
      await db.prepare("INSERT INTO message_events(message_id,channel,kind) VALUES(?,?,'edited')").run(id,message.channel);
    });
    eventsChanged(message.channel);
    return serializeMessage({...message,text:storedText},request.user);
  });
  // Mensagens fixadas: referências guardadas em arquivo (server/data/pins.json); o conteúdo vem da mensagem.
  app.get('/pins', async (request,reply) => {
    reply.header('Cache-Control','no-store');
    const channel=request.query.channel;
    const access=await conversationAccess(channel,request.user,{cached:true});
    if(!access.ok)return reply.code(access.status).send({error:access.error});
    const list=pins.list(channel);
    if(!list.length)return {pins:[],max:MAX_PINS_PER_CHANNEL};
    const ids=list.map(pin=>pin.id);
    const rows=await db.prepare(`SELECT id,name,text,timestamp,channel,user_id,reply_to_id FROM messages WHERE id IN (${ids.map(()=>'?').join(',')}) AND channel=? AND deleted_at IS NULL`).all(...ids,channel);
    pins.keepOnly(channel,new Set(rows.map(row=>row.id)));
    const messages=new Map((await serializeMessages(rows,request.user)).map(message=>[message.id,message]));
    const pinners=[...new Set(list.map(pin=>pin.pinnedBy))];
    const names=new Map((await db.prepare(`SELECT id,username FROM users WHERE id IN (${pinners.map(()=>'?').join(',')})`).all(...pinners)).map(user=>[user.id,user.username]));
    return {max:MAX_PINS_PER_CHANNEL,pins:list.filter(pin=>messages.has(pin.id)).map(pin=>{const message=messages.get(pin.id);return {message,pinnedAt:pin.pinnedAt,pinnedBy:names.get(pin.pinnedBy)??null,canUnpin:(request.user.role==='admin'&&!isDm(channel))||pin.pinnedBy===request.user.id||message.user_id===request.user.id||isDm(channel)};})};
  });
  app.post('/messages/:id/pin', async (request,reply) => {
    const id=Number(request.params.id);
    if(!Number.isSafeInteger(id)||id<=0)return reply.code(404).send({error:'Mensagem não encontrada.'});
    const message=await db.prepare('SELECT id,channel FROM messages WHERE id=? AND deleted_at IS NULL').get(id);
    if(!message||!(await conversationAccess(message.channel,request.user)).ok)return reply.code(404).send({error:'Mensagem não encontrada.'});
    const result=pins.add(message.channel,id,request.user.id);
    if(result==='full')return reply.code(409).send({error:`Este canal já tem ${MAX_PINS_PER_CHANNEL} mensagens fixadas. Desafixe alguma antes de fixar outra.`});
    if(result==='added')activity.record('message-pin',{actor:request.user.username,channel:logChannel(message.channel)});
    return {ok:true,id,channel:message.channel};
  });
  app.delete('/messages/:id/pin', async (request,reply) => {
    const id=Number(request.params.id);
    const pin=Number.isSafeInteger(id)?pins.find(id):null;
    if(!pin)return reply.code(404).send({error:'Esta mensagem não está fixada.'});
    const message=await db.prepare('SELECT user_id FROM messages WHERE id=?').get(id);
    // Em conversa privada, qualquer um dos dois participantes desafixa; ninguém de fora.
    if(isDm(pin.channel)){if(!(await conversationAccess(pin.channel,request.user)).ok)return reply.code(404).send({error:'Esta mensagem não está fixada.'});}
    else if(request.user.role!=='admin'&&pin.pinnedBy!==request.user.id&&message?.user_id!==request.user.id)return reply.code(403).send({error:'Só quem fixou, o autor da mensagem ou um administrador pode desafixar.'});
    pins.remove(id);
    activity.record('message-unpin',{actor:request.user.username,channel:logChannel(pin.channel)});
    return {ok:true,id};
  });
  return app;
}
