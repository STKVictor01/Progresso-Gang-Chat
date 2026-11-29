// Reconhece links de vídeo para mostrar um player dentro da mensagem, como no Discord.
// Função pura: não faz requisições; o player só carrega quando a pessoa clica em reproduzir.
export type VideoEmbed = {
  provider: string;
  // Endereço do player (iframe) ou do arquivo, quando kind é "file".
  src: string;
  kind: 'iframe' | 'file';
  vertical: boolean;
  thumbnail?: string;
  href: string;
};

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const SAFE = /^[A-Za-z0-9_-]{1,100}$/;
const TWITCH_RESERVED = new Set(['directory', 'videos', 'settings', 'subscriptions', 'inventory', 'wallet', 'drops', 'search', 'downloads', 'jobs', 'p', 'turbo', 'friends', 'messages', 'login', 'signup', 'store', 'prime']);

function seconds(value: string | null) {
  if (!value) return 0;
  if (/^\d+s?$/.test(value)) return parseInt(value, 10);
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!parts || !value) return 0;
  return (+(parts[1] ?? 0)) * 3600 + (+(parts[2] ?? 0)) * 60 + (+(parts[3] ?? 0));
}

function youtube(url: URL, host: string): VideoEmbed | null {
  let id: string | undefined, vertical = false;
  const path = url.pathname.split('/').filter(Boolean);
  if (host === 'youtu.be') id = path[0];
  else if (['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) {
    if (path[0] === 'watch') id = url.searchParams.get('v') ?? undefined;
    else if (['embed', 'live', 'v', 'e'].includes(path[0])) id = path[1];
    else if (path[0] === 'shorts') { id = path[1]; vertical = true; }
  }
  if (!id || !YT_ID.test(id)) return null;
  const start = seconds(url.searchParams.get('t') ?? url.searchParams.get('start'));
  const src = new URL('https://www.youtube-nocookie.com/embed/' + id);
  src.searchParams.set('autoplay', '1');
  src.searchParams.set('rel', '0');
  src.searchParams.set('playsinline', '1');
  if (start) src.searchParams.set('start', String(start));
  return { provider: 'YouTube', src: src.href, kind: 'iframe', vertical, thumbnail: 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg', href: url.href };
}

function vimeo(url: URL, host: string): VideoEmbed | null {
  const path = url.pathname.split('/').filter(Boolean);
  let id: string | undefined, hash = url.searchParams.get('h');
  if (host === 'player.vimeo.com' && path[0] === 'video') id = path[1];
  else if (host === 'vimeo.com') {
    const index = path.findIndex(part => /^\d+$/.test(part));
    if (index >= 0) { id = path[index]; if (!hash && path[index + 1] && /^[a-f0-9]{6,20}$/.test(path[index + 1])) hash = path[index + 1]; }
  }
  if (!id || !/^\d{1,12}$/.test(id)) return null;
  const src = new URL('https://player.vimeo.com/video/' + id);
  if (hash && /^[a-f0-9]{6,20}$/.test(hash)) src.searchParams.set('h', hash);
  src.searchParams.set('autoplay', '1');
  src.searchParams.set('dnt', '1');
  return { provider: 'Vimeo', src: src.href, kind: 'iframe', vertical: false, href: url.href };
}

function twitch(url: URL, host: string, parent: string): VideoEmbed | null {
  const path = url.pathname.split('/').filter(Boolean);
  let src: URL | null = null;
  if (host === 'clips.twitch.tv' && path[0] && SAFE.test(path[0]) && path[0] !== 'embed') {
    src = new URL('https://clips.twitch.tv/embed'); src.searchParams.set('clip', path[0]);
  } else if (host === 'twitch.tv' || host === 'm.twitch.tv') {
    if (path[1] === 'clip' && path[2] && SAFE.test(path[2])) { src = new URL('https://clips.twitch.tv/embed'); src.searchParams.set('clip', path[2]); }
    else if (path[0] === 'videos' && path[1] && /^\d{1,15}$/.test(path[1])) { src = new URL('https://player.twitch.tv/'); src.searchParams.set('video', 'v' + path[1]); }
    else if (path.length === 1 && /^[A-Za-z0-9_]{3,25}$/.test(path[0]) && !TWITCH_RESERVED.has(path[0].toLowerCase())) { src = new URL('https://player.twitch.tv/'); src.searchParams.set('channel', path[0]); }
  }
  if (!src) return null;
  src.searchParams.set('parent', parent);
  src.searchParams.set('autoplay', 'true');
  return { provider: 'Twitch', src: src.href, kind: 'iframe', vertical: false, href: url.href };
}

function tiktok(url: URL, host: string): VideoEmbed | null {
  if (host !== 'tiktok.com' && host !== 'm.tiktok.com') return null;
  const match = /^\/@[^/]+\/video\/(\d{8,25})\/?$/.exec(url.pathname) ?? /^\/embed(?:\/v2)?\/(\d{8,25})\/?$/.exec(url.pathname);
  if (!match) return null;
  return { provider: 'TikTok', src: 'https://www.tiktok.com/embed/v2/' + match[1], kind: 'iframe', vertical: true, href: url.href };
}

function streamable(url: URL, host: string): VideoEmbed | null {
  if (host !== 'streamable.com') return null;
  const path = url.pathname.split('/').filter(Boolean);
  const id = path[0] === 'e' || path[0] === 'o' ? path[1] : path.length === 1 ? path[0] : undefined;
  if (!id || !/^[a-z0-9]{3,12}$/i.test(id)) return null;
  return { provider: 'Streamable', src: 'https://streamable.com/e/' + id + '?autoplay=1', kind: 'iframe', vertical: false, href: url.href };
}

export function parseVideo(href: string, parent = 'localhost'): VideoEmbed | null {
  let url: URL;
  try { url = new URL(href); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const found = youtube(url, host) ?? vimeo(url, host) ?? twitch(url, host, parent) ?? tiktok(url, host) ?? streamable(url, host);
  if (found) return found;
  // Arquivo de vídeo direto: só https, para não misturar conteúdo inseguro.
  if (url.protocol === 'https:' && /\.(mp4|webm|mov|m4v)$/i.test(url.pathname)) {
    return { provider: 'Vídeo', src: url.href, kind: 'file', vertical: false, href: url.href };
  }
  return null;
}
