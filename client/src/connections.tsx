import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, jsonApi } from './api';
import { useAccount } from './accounts';

// Conexões: amigos, pedidos, bloqueios, conversas privadas, status e privacidade.
export type Availability = 'online' | 'away' | 'busy';
export type Presence = Availability | 'offline';
export type ConnectionSettings = { friendRequests:'everyone'|'nobody'; directMessages:'friends'|'everyone'; calls:'friends'|'nobody'; availability:Availability };
export type Thread = { channel:string; userId:string; unread:number; lastAt:number; last:{ fromMe:boolean; deleted:boolean; text:string } | null };
type Overview = { me:{ id:string; settings:ConnectionSettings }; friends:string[]; incoming:string[]; outgoing:string[]; blocked:string[]; status:Record<string,Presence>; threads:Thread[] };
export type Relation = 'self' | 'friends' | 'incoming' | 'outgoing' | 'blocked' | 'none';

type ConnectionsState = {
  enabled:boolean; ready:boolean; data:Overview | null;
  unreadTotal:number; requestCount:number;
  relation:(userId:string) => Relation; statusOf:(userId:string) => Presence;
  refresh:() => Promise<void>;
  addFriend:(target:{username?:string; userId?:string}) => Promise<'friends'|'outgoing'>;
  accept:(userId:string) => Promise<void>; removeFriend:(userId:string) => Promise<void>;
  block:(userId:string) => Promise<void>; unblock:(userId:string) => Promise<void>;
  report:(userId:string, reason:string) => Promise<void>;
  updateSettings:(changes:Partial<ConnectionSettings>) => Promise<void>;
  openThread:(userId:string) => Promise<string>;
  muted:Set<string>; toggleMute:(userId:string) => void;
};
const ConnectionsContext = createContext<ConnectionsState | null>(null);
// eslint-disable-next-line react-refresh/only-export-components
export function useConnections() { const value = useContext(ConnectionsContext); if (!value) throw Error('Conexões não carregadas'); return value; }
// Mesmo formato do servidor: "dm:<id menor>:<id maior>".
// eslint-disable-next-line react-refresh/only-export-components
export function dmChannelFor(a:string, b:string) { return 'dm:' + [a, b].sort().join(':'); }
// Abre a área de Conexões (opcionalmente numa conversa) a partir de qualquer parte do app.
// eslint-disable-next-line react-refresh/only-export-components
export function openConnections(peerId?:string | null) { window.dispatchEvent(new CustomEvent('pg-open-connections', { detail:{ peerId:peerId ?? null } })); }
// eslint-disable-next-line react-refresh/only-export-components
export const STATUS_LABEL:Record<Presence,string> = { online:'Online', away:'Ausente', busy:'Ocupado', offline:'Offline' };

export function ConnectionsProvider({ children }:{ children:ReactNode }) {
  const { user } = useAccount();
  const [data, setData] = useState<Overview | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [ready, setReady] = useState(false);
  const mutedKey = 'pg-dm-muted:' + user.id;
  const [muted, setMuted] = useState<Set<string>>(() => { try { return new Set(JSON.parse(localStorage.getItem(mutedKey) || '[]')); } catch { return new Set(); } });
  const running = useRef(false);
  const refresh = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      const response = await api('/api/connections', { cache:'no-store' });
      // 503: falta a migração; 404: servidor de uma versão anterior às Conexões.
      if (response.status === 503 || response.status === 404) { setEnabled(false); return; }
      if (!response.ok) return;
      setEnabled(true); setData(await response.json() as Overview);
    } catch { /* Sem conexão: tenta na próxima. */ }
    finally { running.current = false; setReady(true); }
  }, []);
  useEffect(() => {
    let timer:number | undefined, active = true;
    const schedule = () => { window.clearTimeout(timer); timer = window.setTimeout(async () => { await refresh(); if (active) schedule(); }, !enabled ? 300000 : document.hidden ? 30000 : 8000); };
    const back = () => { if (!document.hidden) { void refresh(); schedule(); } };
    const initial = window.setTimeout(() => void refresh(), 0); schedule();
    window.addEventListener('pg-connections-changed', back);
    document.addEventListener('visibilitychange', back);
    return () => { active = false; window.clearTimeout(initial); window.clearTimeout(timer); window.removeEventListener('pg-connections-changed', back); document.removeEventListener('visibilitychange', back); };
  }, [refresh, enabled]);
  const after = async (request:Promise<unknown>) => { await request; await refresh(); };
  const value = useMemo<ConnectionsState>(() => ({
    enabled, ready, data,
    unreadTotal:(data?.threads ?? []).filter(thread => !muted.has(thread.userId)).reduce((sum, thread) => sum + thread.unread, 0),
    requestCount:data?.incoming.length ?? 0,
    relation:userId => {
      if (userId === user.id) return 'self';
      if (!data) return 'none';
      if (data.blocked.includes(userId)) return 'blocked';
      if (data.friends.includes(userId)) return 'friends';
      if (data.incoming.includes(userId)) return 'incoming';
      if (data.outgoing.includes(userId)) return 'outgoing';
      return 'none';
    },
    statusOf:userId => data?.status[userId] ?? 'offline',
    refresh,
    addFriend:async target => { const result = await jsonApi('/api/friends', 'POST', target) as { status:'friends'|'outgoing' }; await refresh(); return result.status; },
    accept:userId => after(jsonApi('/api/friends/' + userId + '/accept', 'POST', {})),
    removeFriend:userId => after(jsonApi('/api/friends/' + userId, 'DELETE')),
    block:userId => after(jsonApi('/api/blocks/' + userId, 'POST', {})),
    unblock:userId => after(jsonApi('/api/blocks/' + userId, 'DELETE')),
    report:async (userId, reason) => { await jsonApi('/api/reports', 'POST', { userId, reason }); },
    updateSettings:changes => after(jsonApi('/api/connections/settings', 'PATCH', changes)),
    openThread:async userId => { const result = await jsonApi('/api/dm/open', 'POST', { userId }) as { channel:string }; await refresh(); return result.channel; },
    muted,
    toggleMute:userId => setMuted(previous => {
      const next = new Set(previous); if (next.has(userId)) next.delete(userId); else next.add(userId);
      try { localStorage.setItem(mutedKey, JSON.stringify([...next])); } catch { /* Preferência opcional. */ }
      return next;
    }),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [enabled, ready, data, muted, refresh, user.id, mutedKey]);
  return <ConnectionsContext.Provider value={value}>{children}</ConnectionsContext.Provider>;
}

// Privacidade e status, dentro de Configurações.
export function PrivacySettings() {
  const { enabled, data, updateSettings } = useConnections();
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [error, setError] = useState('');
  if (!enabled) return null;
  const settings = data?.me.settings;
  async function change(changes:Partial<ConnectionSettings>) {
    setBusy(true); setError(''); setMessage('');
    try { await updateSettings(changes); setMessage('Preferência salva.'); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Não foi possível salvar.'); }
    finally { setBusy(false); }
  }
  return <section className="settings-section privacy-settings" aria-labelledby="privacy-title">
    <h3 id="privacy-title">Privacidade e Conexões</h3>
    <p>Escolha quem pode chamar você para conversar. Administradores do servidor não têm acesso às suas conversas privadas.</p>
    <label>Pedidos de amizade<select value={settings?.friendRequests ?? 'everyone'} disabled={busy || !settings} onChange={event => void change({ friendRequests:event.target.value as ConnectionSettings['friendRequests'] })}><option value="everyone">Qualquer membro</option><option value="nobody">Ninguém</option></select></label>
    <label>Mensagens privadas<select value={settings?.directMessages ?? 'friends'} disabled={busy || !settings} onChange={event => void change({ directMessages:event.target.value as ConnectionSettings['directMessages'] })}><option value="friends">Só amigos</option><option value="everyone">Qualquer membro</option></select></label>
    <label>Chamadas privadas<select value={settings?.calls ?? 'friends'} disabled={busy || !settings} onChange={event => void change({ calls:event.target.value as ConnectionSettings['calls'] })}><option value="friends">Só amigos</option><option value="nobody">Ninguém</option></select></label>
    {message && <p className="profile-saved" role="status">{message}</p>}
    {error && <p className="error-message" role="alert">{error}</p>}
  </section>;
}

// No perfil de outra pessoa: adicionar amigo, aceitar pedido e enviar mensagem.
export function ProfileConnectionActions({ userId, onNavigate }:{ userId:string; onNavigate:() => void }) {
  const connections = useConnections();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  if (!connections.enabled) return null;
  const relation = connections.relation(userId);
  async function run(action:() => Promise<unknown>) {
    setBusy(true); setError('');
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Não foi possível concluir.'); }
    finally { setBusy(false); }
  }
  const friendButton = relation === 'friends' ? <span className="profile-relation">✓ Amigos</span>
    : relation === 'incoming' ? <button type="button" className="button primary" disabled={busy} onClick={() => void run(() => connections.accept(userId))}>Aceitar pedido</button>
    : relation === 'outgoing' ? <button type="button" className="button subtle" disabled={busy} onClick={() => void run(() => connections.removeFriend(userId))} title="Cancelar pedido">Pedido enviado · Cancelar</button>
    : relation === 'blocked' ? <span className="profile-relation">Bloqueado</span>
    : <button type="button" className="button subtle" disabled={busy} onClick={() => void run(() => connections.addFriend({ userId }))}>Adicionar amigo</button>;
  return <div className="profile-connection-actions">
    {friendButton}
    {relation !== 'blocked' && <button type="button" className="button primary" onClick={() => { onNavigate(); openConnections(userId); }}>Enviar mensagem</button>}
    {error && <p className="error-message" role="alert">{error}</p>}
  </div>;
}
