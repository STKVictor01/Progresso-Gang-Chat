import { api } from './api';

// Título, descrição, capa e canal de um link, buscados pelo servidor (com cache curto).
export type Card = {title?:string; description?:string; thumbnail?:string; author?:string};
const cache = new Map<string,{ until:number; result:Promise<Card> }>();
export function linkInfo(target:string) {
  const url=new URL(target);
  url.hash='';
  const href=url.href;
  const hit = cache.get(href);
  if (hit && hit.until > Date.now()) return hit.result;
  const entry = {until:Date.now()+15*60000, result:api('/api/link-preview',{
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({url:href}),
  }).then(async response => {
    if (!response.ok) throw Error();
    return await response.json() as Card;
  }).catch(() => { cache.delete(href); return {} as Card; })};
  if (cache.size >= 60) cache.delete(cache.keys().next().value!);
  cache.set(href,entry);
  return entry.result;
}
