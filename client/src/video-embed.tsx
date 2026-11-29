import { useState } from 'react';
import type { VideoEmbed } from './video-embeds';

// Player de vídeo dentro da mensagem. Fica como capa até a pessoa clicar: assim o chat
// não carrega players pesados de terceiros nem toca nada sozinho.
export function VideoPlayer({video}:{video:VideoEmbed}) {
  const [playing,setPlaying]=useState(false);
  const [thumbFailed,setThumbFailed]=useState(false);
  const label=video.provider==='Vídeo' ? 'vídeo' : 'vídeo do '+video.provider;
  return <figure className={'video-embed'+(video.vertical ? ' is-vertical' : '')} data-provider={video.provider}>
    <figcaption><span className="video-embed-provider">{video.provider}</span><a href={video.href} target="_blank" rel="noopener noreferrer">Abrir {video.provider==='Vídeo' ? 'em nova aba' : 'no '+video.provider}</a></figcaption>
    <div className="video-embed-frame">
      {video.kind==='file'
        ? <video src={video.src} controls playsInline preload="metadata" aria-label={'Reproduzir '+label}/>
        : playing
          ? <iframe src={video.src} title={'Player de '+label} allow="autoplay; encrypted-media; picture-in-picture; fullscreen; clipboard-write" allowFullScreen referrerPolicy="strict-origin-when-cross-origin" sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"/>
          : <button type="button" className="video-embed-cover" onClick={()=>setPlaying(true)} aria-label={'Reproduzir '+label}>
              {video.thumbnail && !thumbFailed && <img src={video.thumbnail} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={()=>setThumbFailed(true)}/>}
              <span className="video-embed-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="26" height="26"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg></span>
            </button>}
    </div>
  </figure>;
}
