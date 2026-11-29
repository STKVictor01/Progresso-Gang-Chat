import { useEffect, useRef, useState } from 'react';
import { linkInfo } from './link-info';
import type { Card } from './link-info';

export function LinkCard({href}:{href:string}) {
  const anchor = useRef<HTMLAnchorElement>(null);
  const [card,setCard] = useState<Card>({});
  useEffect(() => {
    const element = anchor.current;
    if (!element) return;
    let active = true;
    const request = () => { void linkInfo(href).then(value => { if (active) setCard(value); }); };
    const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
      if (entries.some(entry=>entry.isIntersecting)) { observer?.disconnect(); request(); }
    }) : null;
    if (observer) observer.observe(element); else request();
    return () => { active=false; observer?.disconnect(); };
  },[href]);
  const url = new URL(href);
  return <a ref={anchor} className="news-link-card" href={href} target="_blank" rel="noopener noreferrer">
    {card.thumbnail && <img alt="" src={card.thumbnail} loading="lazy" decoding="async"/>}
    <span className="news-link-copy"><small>{url.host}</small><strong>{card.title || (url.pathname !== '/' ? url.pathname : url.hostname)}</strong>
      {card.description && <span>{card.description}</span>}
    </span>
  </a>;
}
