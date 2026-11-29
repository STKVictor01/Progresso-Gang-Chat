import { useEffect, useRef, useState } from 'react';
import { linkInfo } from './link-info';
import type { Card } from './link-info';
import type { VideoEmbed } from './video-embeds';

function fileName(href:string) {
  const last=new URL(href).pathname.split('/').pop() || '';
  try { return decodeURIComponent(last); } catch { return last; }
}

// Cartão de vídeo no estilo do Discord: site, canal, título e a capa grande com play.
// O player só carrega quando a pessoa clica, para o chat não tocar nada sozinho.
export function VideoPlayer({video}:{video:VideoEmbed}) {
  const box=useRef<HTMLElement>(null);
  const [playing,setPlaying]=useState(false);
  const [thumbFailed,setThumbFailed]=useState(false);
  const [info,setInfo]=useState<Card>({});
  useEffect(()=>{
    const element=box.current;
    if (!element || video.kind==='file') return;
    let active=true;
    const request=()=>{ void linkInfo(video.href).then(value=>{ if (active) setInfo(value); }); };
    const observer=typeof IntersectionObserver==='function' ? new IntersectionObserver(entries=>{
      if (entries.some(entry=>entry.isIntersecting)) { observer?.disconnect(); request(); }
    },{rootMargin:'200px'}) : null;
    if (observer) observer.observe(element); else request();
    return ()=>{ active=false; observer?.disconnect(); };
  },[video.href,video.kind]);
  const label=video.provider==='Vídeo' ? 'vídeo' : 'vídeo do '+video.provider;
  const title=info.title || (video.kind==='file' ? fileName(video.href) : '');
  return <figure ref={box} className={'video-embed'+(video.vertical ? ' is-vertical' : '')} data-provider={video.provider}>
    <figcaption>
      <span className="video-embed-provider">{video.provider==='Vídeo' ? new URL(video.href).hostname : video.provider}</span>
      {info.author && <strong className="video-embed-author">{info.author}</strong>}
      <a className="video-embed-title" href={video.href} target="_blank" rel="noopener noreferrer">{title || 'Abrir no '+video.provider}</a>
    </figcaption>
    <div className="video-embed-frame">
      {video.kind==='file'
        ? <video src={video.src} controls playsInline preload="metadata" aria-label={'Reproduzir '+label}/>
        : playing
          ? <iframe src={video.src} title={title || 'Player de '+label} allow="autoplay; encrypted-media; picture-in-picture; fullscreen; clipboard-write" allowFullScreen referrerPolicy="strict-origin-when-cross-origin" sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"/>
          : <button type="button" className="video-embed-cover" onClick={()=>setPlaying(true)} aria-label={'Reproduzir '+(title ? title : label)}>
              {(video.thumbnail || info.thumbnail) && !thumbFailed && <img src={video.thumbnail || info.thumbnail} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={()=>setThumbFailed(true)}/>}
              <span className="video-embed-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="26" height="26"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg></span>
            </button>}
    </div>
  </figure>;
}
