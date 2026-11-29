import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVideo } from '../src/video-embeds.ts';

test('YouTube: links comuns, curtos, Shorts e tempo inicial viram player sem cookies',()=>{
  const watch=parseVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s');
  assert.equal(watch.provider,'YouTube');
  assert.equal(new URL(watch.src).origin,'https://www.youtube-nocookie.com');
  assert.equal(new URL(watch.src).pathname,'/embed/dQw4w9WgXcQ');
  assert.equal(new URL(watch.src).searchParams.get('start'),'90');
  assert.equal(watch.thumbnail,'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  assert.equal(watch.vertical,false);
  assert.equal(new URL(parseVideo('https://youtu.be/dQw4w9WgXcQ?t=42').src).searchParams.get('start'),'42');
  assert.equal(parseVideo('https://m.youtube.com/watch?v=dQw4w9WgXcQ').provider,'YouTube');
  assert.equal(parseVideo('https://youtube.com/shorts/dQw4w9WgXcQ').vertical,true);
  assert.equal(parseVideo('https://www.youtube.com/live/dQw4w9WgXcQ').provider,'YouTube');
  for(const href of ['https://www.youtube.com/','https://www.youtube.com/watch?v=curto','https://www.youtube.com/@canal','https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ','https://notyoutube.com/watch?v=dQw4w9WgXcQ'])assert.equal(parseVideo(href),null,href);
});

test('Twitch usa o domínio do chat como "parent" e ignora páginas que não são vídeo',()=>{
  const clip=new URL(parseVideo('https://www.twitch.tv/gaules/clip/AbcDef-123','chat.exemplo.com').src);
  assert.equal(clip.origin+clip.pathname,'https://clips.twitch.tv/embed');
  assert.equal(clip.searchParams.get('clip'),'AbcDef-123');
  assert.equal(clip.searchParams.get('parent'),'chat.exemplo.com');
  assert.equal(new URL(parseVideo('https://clips.twitch.tv/AbcDef').src).searchParams.get('clip'),'AbcDef');
  assert.equal(new URL(parseVideo('https://www.twitch.tv/videos/123456').src).searchParams.get('video'),'v123456');
  assert.equal(new URL(parseVideo('https://twitch.tv/gaules').src).searchParams.get('channel'),'gaules');
  for(const href of ['https://www.twitch.tv/directory','https://www.twitch.tv/','https://www.twitch.tv/gaules/about'])assert.equal(parseVideo(href),null,href);
});

test('Vimeo, TikTok, Streamable e arquivos de vídeo',()=>{
  assert.equal(parseVideo('https://vimeo.com/76979871').src,'https://player.vimeo.com/video/76979871?autoplay=1&dnt=1');
  assert.equal(new URL(parseVideo('https://vimeo.com/76979871/abc123def').src).searchParams.get('h'),'abc123def');
  const tiktok=parseVideo('https://www.tiktok.com/@alguem/video/7234567890123456789');
  assert.equal(tiktok.src,'https://www.tiktok.com/embed/v2/7234567890123456789');
  assert.equal(tiktok.vertical,true);
  assert.equal(parseVideo('https://streamable.com/abc12').src,'https://streamable.com/e/abc12?autoplay=1');
  const file=parseVideo('https://cdn.exemplo.com/clipes/gol.mp4');
  assert.deepEqual([file.kind,file.src],['file','https://cdn.exemplo.com/clipes/gol.mp4']);
  assert.equal(parseVideo('http://cdn.exemplo.com/gol.mp4'),null);
  for(const href of ['https://example.com/regras','javascript:alert(1)','https://user:senha@youtube.com/watch?v=dQw4w9WgXcQ','não é link'])assert.equal(parseVideo(href),null,href);
});
