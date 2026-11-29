import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useAccount } from './accounts';
import { usePresence } from './presence';
import { ProfileAvatar } from './profile-card';
import { MenuButton } from './menu';
import { ChannelChat } from './channel-chat';
import { STATUS_LABEL, dmChannelFor, useConnections } from './connections';
import type { Availability, Presence, Relation } from './connections';
import { usePrivateCall } from './private-call';
import { gifId } from './giphy';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
type Tab = 'threads' | 'online' | 'all' | 'requests' | 'blocked';
type Person = { id:string; name:string; avatarUrl:string | null; status?:string };

function useMessage() {
  const [text, setText] = useState(''), [kind, setKind] = useState<'ok'|'error'>('ok');
  return { text, kind, ok:(value:string) => { setKind('ok'); setText(value); }, fail:(cause:unknown, fallback:string) => { setKind('error'); setText(cause instanceof Error ? cause.message : fallback); }, clear:() => setText('') };
}

export function PresenceAvatar({ person, status }:{ person:Person; status:Presence }) {
  return <span className="presence-avatar"><ProfileAvatar person={person} className="member-avatar"/><i className={'presence-dot is-' + status} aria-hidden="true"/></span>;
}

function AddFriendDialog({ onClose }:{ onClose:() => void }) {
  const { addFriend } = useConnections();
  const { user } = useAccount();
  const [value, setValue] = useState(''), [busy, setBusy] = useState(false);
  const message = useMessage();
  async function submit(event:FormEvent) {
    event.preventDefault(); if (busy || !value.trim()) return;
    setBusy(true); message.clear();
    try {
      const target = value.trim();
      const status = await addFriend(UUID.test(target) ? { userId:target } : { username:target });
      message.ok(status === 'friends' ? 'Vocês agora são amigos.' : 'Pedido de amizade enviado.'); setValue('');
    } catch (cause) { message.fail(cause, 'Não foi possível enviar o pedido.'); }
    finally { setBusy(false); }
  }
  return <dialog className="admin-dialog add-friend-dialog" ref={element => { if (element && !element.open) element.showModal(); }} onCancel={onClose} onClose={onClose} aria-labelledby="add-friend-title">
    <header><h2 id="add-friend-title">Adicionar amigo</h2><button type="button" className="button subtle" onClick={onClose}>Fechar</button></header>
    <form onSubmit={submit} className="add-friend-form">
      <label htmlFor="add-friend-input">Nome de usuário ou ID</label>
      <div className="add-friend-row"><input id="add-friend-input" value={value} onChange={event => setValue(event.target.value)} placeholder="Ex.: Leone" autoComplete="off" autoFocus maxLength={64} disabled={busy}/><button type="submit" className="button primary" disabled={busy || !value.trim()}>{busy ? 'Enviando…' : 'Enviar pedido'}</button></div>
      <small>Também dá para adicionar pelo perfil de quem está na lista de membros.</small>
      {message.text && <p className={message.kind === 'error' ? 'error-message' : 'profile-saved'} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>}
    </form>
    <div className="my-id"><span>Seu ID</span><code>{user.id}</code><button type="button" className="button subtle" onClick={() => { void navigator.clipboard?.writeText(user.id).then(() => message.ok('ID copiado.')).catch(() => message.fail(null, 'Não foi possível copiar.')); }}>Copiar</button></div>
  </dialog>;
}

function ReportDialog({ person, onClose }:{ person:Person; onClose:() => void }) {
  const { report } = useConnections();
  const [reason, setReason] = useState(''), [busy, setBusy] = useState(false), [sent, setSent] = useState(false);
  const message = useMessage();
  async function submit(event:FormEvent) {
    event.preventDefault(); if (busy) return;
    setBusy(true); message.clear();
    try { await report(person.id, reason); setSent(true); }
    catch (cause) { message.fail(cause, 'Não foi possível enviar a denúncia.'); }
    finally { setBusy(false); }
  }
  return <dialog className="admin-dialog report-dialog" ref={element => { if (element && !element.open) element.showModal(); }} onCancel={onClose} onClose={onClose} aria-labelledby="report-title">
    <header><h2 id="report-title">Denunciar {person.name}</h2><button type="button" className="button subtle" onClick={onClose}>Fechar</button></header>
    {sent ? <p className="profile-saved" role="status">Denúncia enviada aos administradores. Se quiser parar de receber mensagens dessa pessoa, use Bloquear.</p>
      : <form onSubmit={submit} className="report-form">
        <label htmlFor="report-reason">O que aconteceu?</label>
        <textarea id="report-reason" value={reason} onChange={event => setReason(event.target.value)} minLength={5} maxLength={500} required rows={4} placeholder="Descreva em poucas palavras."/>
        <small>Os administradores recebem só este texto. O conteúdo das suas conversas privadas não é enviado.</small>
        {message.text && <p className="error-message" role="alert">{message.text}</p>}
        <button type="submit" className="button primary" disabled={busy || reason.trim().length < 5}>{busy ? 'Enviando…' : 'Enviar denúncia'}</button>
      </form>}
  </dialog>;
}

function snippet(text:string) { return gifId(text) ? 'GIF' : text || 'Arquivo ou imagem'; }

function PersonRow({ person, status, relation, subtitle, unread, active, onOpen, actions }:{ person:Person; status:Presence; relation:Relation; subtitle:string; unread?:number; active?:boolean; onOpen?:() => void; actions?:React.ReactNode }) {
  const label = person.name + ', ' + STATUS_LABEL[status] + (unread ? ', ' + unread + ' mensagens não lidas' : '');
  return <li className={'connection-row' + (active ? ' active' : '') + (unread ? ' has-unread' : '')}>
    {onOpen ? <button type="button" className="connection-open" onClick={onOpen} aria-label={label} aria-current={active ? 'page' : undefined}>
      <PresenceAvatar person={person} status={relation === 'blocked' ? 'offline' : status}/>
      <span className="connection-copy"><strong>{person.name}</strong><small>{subtitle}</small></span>
      {Boolean(unread) && <span className="connection-unread" aria-hidden="true">{unread! > 99 ? '99+' : unread}</span>}
    </button> : <div className="connection-open is-static"><PresenceAvatar person={person} status={status}/><span className="connection-copy"><strong>{person.name}</strong><small>{subtitle}</small></span></div>}
    {actions && <div className="connection-actions">{actions}</div>}
  </li>;
}

export function ConnectionsView({ peerId, setPeer, visible }:{ peerId:string | null; setPeer:(peerId:string | null) => void; visible:boolean }) {
  const connections = useConnections();
  const { profiles } = usePresence();
  const { data, enabled, ready } = connections;
  const [chosenTab, setTab] = useState<Tab | null>(null);
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState('');
  const message = useMessage();
  const person = (id:string):Person => { const profile = profiles.find(item => item.id === id); return { id, name:profile?.name ?? 'Conta removida', avatarUrl:profile?.avatarUrl ?? null, status:profile?.status }; };
  const matches = (id:string) => !query.trim() || person(id).name.toLocaleLowerCase('pt-BR').includes(query.trim().toLocaleLowerCase('pt-BR'));
  async function act(key:string, action:() => Promise<unknown>, done?:string) {
    setBusy(key); message.clear();
    try { await action(); if (done) message.ok(done); } catch (cause) { message.fail(cause, 'Não foi possível concluir.'); }
    finally { setBusy(''); }
  }
  // Sem conversas e com pedido recebido, começa pela aba de pedidos.
  const tab:Tab = chosenTab ?? (data && !data.threads.length && data.incoming.length ? 'requests' : 'threads');
  if (!enabled) return <section className="connections connections-off" hidden={!visible} aria-label="Conexões"><div className="connections-empty"><h2>Conexões ainda não ativadas</h2><p>O servidor precisa da atualização do banco de dados para liberar amigos, conversas e chamadas privadas. Avise um administrador.</p></div></section>;
  const friends = data?.friends ?? [], online = friends.filter(id => connections.statusOf(id) !== 'offline');
  const threads = (data?.threads ?? []).filter(thread => matches(thread.userId));
  const tabs:{ id:Tab; label:string; count?:number }[] = [
    { id:'threads', label:'Conversas', count:(data?.threads ?? []).reduce((sum, thread) => sum + (connections.muted.has(thread.userId) ? 0 : thread.unread), 0) },
    { id:'online', label:'Online' },
    { id:'all', label:'Todos' },
    { id:'requests', label:'Pedidos', count:data?.incoming.length ?? 0 },
    { id:'blocked', label:'Bloqueados' },
  ];
  const settings = data?.me.settings;
  const statusLine = (id:string) => { const status = connections.statusOf(id), text = person(id).status; return STATUS_LABEL[status] + (text ? ' · ' + text : ''); };
  const list = () => {
    if (!ready || !data) return <p className="connections-hint">Carregando…</p>;
    if (tab === 'threads') return threads.length ? <ul className="connection-list">{threads.map(thread => <PersonRow key={thread.channel} person={person(thread.userId)} status={connections.statusOf(thread.userId)} relation={connections.relation(thread.userId)} unread={connections.muted.has(thread.userId) ? 0 : thread.unread} active={peerId === thread.userId} onOpen={() => setPeer(thread.userId)}
      subtitle={(connections.muted.has(thread.userId) ? '🔕 ' : '') + (thread.last ? (thread.last.fromMe ? 'Você: ' : '') + (thread.last.deleted ? 'Mensagem excluída' : snippet(thread.last.text)) : 'Conversa iniciada')}/>)}</ul>
      : <p className="connections-hint">{query ? 'Nenhuma conversa com esse nome.' : 'Nenhuma conversa ainda. Abra um amigo e mande um salve.'}</p>;
    if (tab === 'online' || tab === 'all') {
      const ids = (tab === 'online' ? online : friends).filter(matches);
      return ids.length ? <ul className="connection-list">{ids.map(id => <PersonRow key={id} person={person(id)} status={connections.statusOf(id)} relation="friends" active={peerId === id} onOpen={() => setPeer(id)} subtitle={statusLine(id)}/>)}</ul>
        : <p className="connections-hint">{tab === 'online' ? 'Nenhum amigo online agora.' : 'Você ainda não tem amigos aqui. Use "Adicionar amigo".'}</p>;
    }
    if (tab === 'requests') {
      const incoming = data.incoming.filter(matches), outgoing = data.outgoing.filter(matches);
      if (!incoming.length && !outgoing.length) return <p className="connections-hint">Nenhum pedido pendente.</p>;
      return <>
        {incoming.length > 0 && <><h3 className="connections-section">Recebidos</h3><ul className="connection-list">{incoming.map(id => <PersonRow key={id} person={person(id)} status={connections.statusOf(id)} relation="incoming" subtitle="Quer ser seu amigo" actions={<>
          <button type="button" className="button primary" disabled={busy === id} onClick={() => void act(id, () => connections.accept(id), 'Pedido aceito.')}>Aceitar</button>
          <button type="button" className="button subtle" disabled={busy === id} onClick={() => void act(id, () => connections.removeFriend(id), 'Pedido recusado.')}>Recusar</button></>}/>)}</ul></>}
        {outgoing.length > 0 && <><h3 className="connections-section">Enviados</h3><ul className="connection-list">{outgoing.map(id => <PersonRow key={id} person={person(id)} status={connections.statusOf(id)} relation="outgoing" subtitle="Aguardando resposta" actions={
          <button type="button" className="button subtle" disabled={busy === id} onClick={() => void act(id, () => connections.removeFriend(id), 'Pedido cancelado.')}>Cancelar</button>}/>)}</ul></>}
      </>;
    }
    const blocked = data.blocked.filter(matches);
    return blocked.length ? <ul className="connection-list">{blocked.map(id => <PersonRow key={id} person={person(id)} status="offline" relation="blocked" subtitle="Bloqueado" actions={
      <button type="button" className="button subtle" disabled={busy === id} onClick={() => void act(id, () => connections.unblock(id), 'Desbloqueado.')}>Desbloquear</button>}/>)}</ul>
      : <p className="connections-hint">Ninguém bloqueado.</p>;
  };
  return <section className={'connections' + (peerId ? ' has-peer' : '')} hidden={!visible} aria-label="Conexões">
    <div className="connections-list">
      <div className="connections-head">
        <h2>Conexões</h2>
        <button type="button" className="button primary" onClick={() => setAdding(true)}>Adicionar amigo</button>
      </div>
      <label className="my-status"><span>Seu status</span>
        <select value={settings?.availability ?? 'online'} disabled={!settings || busy === 'status'} onChange={event => void act('status', () => connections.updateSettings({ availability:event.target.value as Availability }))}>
          <option value="online">🟢 Disponível</option><option value="away">🟡 Ausente</option><option value="busy">🔴 Ocupado</option>
        </select>
      </label>
      <input className="connections-search" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Pesquisar amigos e conversas" aria-label="Pesquisar amigos e conversas"/>
      <div className="connections-tabs" role="tablist" aria-label="Listas de conexões">
        {tabs.map(item => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} onClick={() => setTab(item.id)}>{item.label}{Boolean(item.count) && <span className="connection-unread">{item.count}</span>}</button>)}
      </div>
      {message.text && <p className={message.kind === 'error' ? 'error-message' : 'profile-saved'} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>}
      <div className="connections-scroll" role="tabpanel" aria-label={tabs.find(item => item.id === tab)?.label}>{list()}</div>
    </div>
    <div className="connections-pane">
      {peerId ? <DirectConversation key={peerId} peerId={peerId} onBack={() => setPeer(null)} visible={visible}/>
        : <div className="connections-empty"><h2>Suas conversas privadas</h2><p>Escolha um amigo para conversar ou ligar. O que você fala aqui não aparece nos canais do servidor, e os administradores não têm acesso.</p></div>}
    </div>
    {adding && <AddFriendDialog onClose={() => setAdding(false)}/>}
  </section>;
}

function DirectConversation({ peerId, onBack, visible }:{ peerId:string; onBack:() => void; visible:boolean }) {
  const { user } = useAccount();
  const connections = useConnections();
  const { profiles, showProfile } = usePresence();
  const calls = usePrivateCall();
  const profile = profiles.find(item => item.id === peerId);
  const peer:Person = { id:peerId, name:profile?.name ?? 'Conta removida', avatarUrl:profile?.avatarUrl ?? null, status:profile?.status };
  const relation = connections.relation(peerId), status = connections.statusOf(peerId);
  const channel = dmChannelFor(user.id, peerId);
  const exists = Boolean(connections.data?.threads.some(thread => thread.channel === channel));
  const [problem, setProblem] = useState(''), [opening, setOpening] = useState(!exists);
  const [reporting, setReporting] = useState(false);
  const message = useMessage();
  const opened = useRef(false);
  useEffect(() => {
    if (exists || opened.current || relation === 'blocked') { setOpening(false); return; }
    opened.current = true;
    connections.openThread(peerId).then(() => setProblem('')).catch(cause => setProblem(cause instanceof Error ? cause.message : 'Não foi possível abrir a conversa.')).finally(() => setOpening(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerId, exists, relation]);
  const muted = connections.muted.has(peerId);
  async function act(action:() => Promise<unknown>, done:string) { message.clear(); try { await action(); message.ok(done); } catch (cause) { message.fail(cause, 'Não foi possível concluir.'); } }
  const items = useMemo(() => [
    { label:'Ver perfil', onSelect:() => showProfile(peerId) },
    { label:muted ? 'Reativar notificações' : 'Silenciar conversa', onSelect:() => connections.toggleMute(peerId) },
    relation === 'friends' ? { label:'Remover amizade', onSelect:() => void act(() => connections.removeFriend(peerId), 'Amizade removida.') }
      : relation === 'incoming' ? { label:'Aceitar pedido de amizade', onSelect:() => void act(() => connections.accept(peerId), 'Vocês agora são amigos.') }
      : relation === 'none' ? { label:'Adicionar amigo', onSelect:() => void act(() => connections.addFriend({ userId:peerId }), 'Pedido enviado.') }
      : { label:'Adicionar amigo', onSelect:() => undefined, hidden:true },
    relation === 'blocked' ? { label:'Desbloquear', onSelect:() => void act(() => connections.unblock(peerId), 'Desbloqueado.') }
      : { label:'Bloquear', danger:true, onSelect:() => { if (window.confirm('Bloquear ' + peer.name + '? Vocês deixam de ser amigos e ninguém consegue mandar mensagens ou ligar para o outro.')) void act(() => connections.block(peerId), 'Bloqueado.'); } },
    { label:'Denunciar', danger:true, onSelect:() => setReporting(true) },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [muted, relation, peerId, peer.name]);
  const inThisCall = calls.inCall && calls.call?.peerId === peerId;
  return <div className="dm">
    <header className="dm-head">
      <button type="button" className="icon-button dm-back" onClick={onBack} aria-label="Voltar para a lista de conversas">←</button>
      <button type="button" className="dm-person" onClick={() => showProfile(peerId)} aria-label={'Ver perfil de ' + peer.name}>
        <PresenceAvatar person={peer} status={relation === 'blocked' ? 'offline' : status}/>
        <span><strong>{peer.name}</strong><small>{relation === 'blocked' ? 'Bloqueado' : STATUS_LABEL[status] + (peer.status ? ' · ' + peer.status : '')}</small></span>
      </button>
      <div className="dm-actions">
        <button type="button" className="icon-button dm-call" disabled={calls.busy || inThisCall || relation === 'blocked'} onClick={() => void calls.start(peerId, false)} aria-label={'Ligar para ' + peer.name} title="Chamada de voz">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z"/></svg></button>
        <button type="button" className="icon-button dm-call" disabled={calls.busy || inThisCall || relation === 'blocked'} onClick={() => void calls.start(peerId, true)} aria-label={'Chamada de vídeo com ' + peer.name} title="Chamada de vídeo">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3"/></svg></button>
        <MenuButton label={'Mais opções da conversa com ' + peer.name} className="icon-button dm-more" items={items}>⋯</MenuButton>
      </div>
    </header>
    {message.text && <p className={'dm-message ' + (message.kind === 'error' ? 'error-message' : 'profile-saved')} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>}
    {relation === 'blocked' ? <div className="connections-empty"><h2>Você bloqueou {peer.name}</h2><p>Desbloqueie pelo menu ⋯ para voltar a conversar.</p></div>
      : opening ? <p className="connections-hint">Abrindo conversa…</p>
      : problem && !exists ? <div className="connections-empty"><h2>Não dá para conversar ainda</h2><p>{problem}</p>{relation === 'none' && <button type="button" className="button primary" onClick={() => void act(() => connections.addFriend({ userId:peerId }), 'Pedido enviado.')}>Adicionar amigo</button>}{relation === 'outgoing' && <p>Seu pedido de amizade está aguardando resposta.</p>}</div>
      : <ChannelChat key={channel} name={user.name} channel={channel} title={'@' + peer.name} visible={visible} peerId={peerId} onDmRead={() => void connections.refresh()}/>}
    {reporting && <ReportDialog person={peer} onClose={() => setReporting(false)}/>}
  </div>;
}

// Aviso de mensagem privada nova quando a conversa não está aberta (e não foi silenciada).
export function DirectMessageNotifier({ openPeer }:{ openPeer:string | null }) {
  const { data, muted } = useConnections();
  const { profiles } = usePresence();
  const previous = useRef<Map<string, number> | null>(null);
  const [toast, setToast] = useState<{ userId:string; name:string; text:string } | null>(null);
  useEffect(() => {
    if (!data) return;
    const current = new Map(data.threads.map(thread => [thread.userId, thread.unread]));
    if (previous.current) for (const thread of data.threads) {
      const before = previous.current.get(thread.userId) ?? 0;
      if (thread.unread > before && thread.userId !== openPeer && !muted.has(thread.userId)) {
        const name = profiles.find(item => item.id === thread.userId)?.name ?? 'Alguém';
        setToast({ userId:thread.userId, name, text:thread.last && !thread.last.fromMe ? snippet(thread.last.text) : 'Nova mensagem' });
        try { const context = new AudioContext(), oscillator = context.createOscillator(), gain = context.createGain(); oscillator.frequency.value = 740; gain.gain.setValueAtTime(0.08, context.currentTime); gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.25); oscillator.connect(gain).connect(context.destination); oscillator.start(); oscillator.stop(context.currentTime + 0.26); oscillator.onended = () => void context.close(); } catch { /* Som opcional. */ }
      }
    }
    previous.current = current;
  }, [data, openPeer, muted, profiles]);
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(null), 7000); return () => window.clearTimeout(timer); }, [toast]);
  if (!toast) return null;
  return <div className="dm-toast" role="status">
    <button type="button" className="dm-toast-open" onClick={() => { window.dispatchEvent(new CustomEvent('pg-open-connections', { detail:{ peerId:toast.userId } })); setToast(null); }}>
      <strong>{toast.name}</strong><span>{toast.text}</span>
    </button>
    <button type="button" className="icon-button" onClick={() => setToast(null)} aria-label="Fechar aviso">×</button>
  </div>;
}
