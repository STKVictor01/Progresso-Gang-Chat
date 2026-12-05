import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { jsonApi } from './api';
import { useAccount } from './accounts';
import { connectRealtime } from './realtime';
import type { RealtimeEvent } from './realtime';
import { messageSound, notificationsSupported, requestNotifications, systemNotify, unlockAudio } from './notify';
import { ConnectionsContext, STATUS_LABEL, useConnections } from './connections-context';
import type { Conversation, ConnectionsData, OwnStatus, Person, Privacy } from './connections-context';
import { usePrivateCall } from './private-call-context';
import { Glyph } from './glyphs';
import { MenuButton } from './menu';
import { channelLabel } from './channel-refs';
import { DirectChat } from './direct-chat';
import { PersonAvatar } from './person-avatar';
import './connections.css';

type Toast = { id: number; title: string; body: string; action?: () => void };
const message = (cause: unknown, fallback = 'Não foi possível concluir. Tente novamente.') => cause instanceof Error ? cause.message : fallback;

export function ConnectionsProvider({ children, onShow, visible }: { children: ReactNode; onShow: () => void; visible: boolean }) {
  const { site } = useAccount();
  const [data, setData] = useState<ConnectionsData | null>(null);
  const [error, setError] = useState('');
  const [live, setLive] = useState(false);
  const [active, setActive] = useState<Conversation | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [reporting, setReporting] = useState<{ person: { id: string; name: string }; messageId?: number } | null>(null);
  const listeners = useRef(new Set<(event: RealtimeEvent) => void>());
  const view = useRef({ visible, activeId: null as string | null });
  const showRef = useRef(onShow);
  useEffect(() => { view.current = { visible, activeId: active?.id ?? null }; showRef.current = onShow; });

  const refresh = useCallback(async () => {
    try {
      const next = await jsonApi('/api/connections') as ConnectionsData;
      setData(next); setError('');
      setActive(current => current ? next.conversations.find(item => item.id === current.id) ?? current : current);
    } catch (cause) { setError(message(cause, 'Não foi possível carregar as conexões.')); }
  }, []);
  const toast = useCallback((item: Omit<Toast, 'id'>) => {
    const id = Date.now() + Math.random();
    setToasts(previous => [...previous.slice(-3), { ...item, id }]);
    setTimeout(() => setToasts(previous => previous.filter(entry => entry.id !== id)), 7000);
  }, []);
  const openById = useCallback(async (id: string) => {
    try { const result = await jsonApi('/api/dm/conversations/' + id); setActive(result.conversation); showRef.current(); }
    catch (cause) { setError(message(cause)); }
  }, []);

  useEffect(() => {
    const enable = () => unlockAudio();
    window.addEventListener('pointerdown', enable); window.addEventListener('keydown', enable);
    return () => { window.removeEventListener('pointerdown', enable); window.removeEventListener('keydown', enable); };
  }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => void refresh(), 250); };
    const stop = connectRealtime(event => {
      for (const listener of listeners.current) listener(event);
      if (event.type !== 'typing' && event.type !== 'peer-read') schedule();
      const data = event.data as Record<string, never>;
      if (event.type === 'dm' && !data.mine && !data.muted) {
        const from = data.from as { name: string } | undefined, conversationId = String(data.conversationId);
        const viewing = view.current.visible && view.current.activeId === conversationId && document.visibilityState === 'visible';
        if (!viewing) {
          messageSound();
          toast({ title: 'Mensagem de ' + (from?.name || 'alguém'), body: channelLabel(String(data.preview || '')), action: () => void openById(conversationId) });
          void systemNotify('Mensagem de ' + (from?.name || 'alguém'), channelLabel(String(data.preview || '')), 'dm-' + conversationId, () => void openById(conversationId));
        }
      }
      if (event.type === 'friend-request') {
        const from = data.from as { name: string } | undefined;
        toast({ title: 'Nova solicitação de amizade', body: (from?.name || 'Alguém') + ' quer se conectar com você.', action: () => showRef.current() });
        void systemNotify('Nova solicitação de amizade', (from?.name || 'Alguém') + ' quer se conectar com você.', 'friend-request');
      }
    }, setLive);
    return () => { stop(); clearTimeout(timer); };
  }, [refresh, toast, openById]);
  useEffect(() => {
    const first = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), live ? 30000 : 8000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [live, refresh]);

  const unread = (data?.conversations.filter(item => !item.muted).reduce((sum, item) => sum + item.unread, 0) ?? 0) + (data?.incoming.length ?? 0);
  useEffect(() => { document.title = (unread ? `(${unread}) ` : '') + site.name; }, [unread, site.name]);

  const act = useCallback(async (path: string, method: string, body?: unknown) => { const result = await jsonApi(path, method, body); await refresh(); return result; }, [refresh]);
  const value = useMemo(() => ({
    data, error, live, unread, refresh, active,
    subscribe: (listener: (event: RealtimeEvent) => void) => { listeners.current.add(listener); return () => { listeners.current.delete(listener); }; },
    openConversation: async (userId: string) => { const result = await jsonApi('/api/dm/conversations', 'POST', { userId }); setActive(result.conversation); showRef.current(); },
    openExisting: (conversation: Conversation) => { setActive(conversation); showRef.current(); },
    closeConversation: () => setActive(null),
    request: async (target: { username?: string; userId?: string }) => (await act('/api/friends/requests', 'POST', target)).status as string,
    accept: async (userId: string) => { await act('/api/friends/requests/' + encodeURIComponent(userId) + '/accept', 'POST'); },
    dismiss: async (userId: string) => { await act('/api/friends/requests/' + encodeURIComponent(userId), 'DELETE'); },
    removeFriend: async (userId: string) => { await act('/api/friends/' + encodeURIComponent(userId), 'DELETE'); },
    block: async (userId: string) => { await act('/api/blocks/' + encodeURIComponent(userId), 'POST'); },
    unblock: async (userId: string) => { await act('/api/blocks/' + encodeURIComponent(userId), 'DELETE'); },
    report: (person: { id: string; name: string }, messageId?: number) => setReporting({ person, messageId }),
    updateSettings: async (settings: Partial<Privacy> & { status?: OwnStatus }) => { await act('/api/connections/settings', 'PATCH', settings); },
    mute: async (conversationId: string, muted: boolean) => { await act('/api/dm/conversations/' + conversationId, 'PATCH', { muted }); },
  }), [data, error, live, unread, refresh, active, act]);

  return <ConnectionsContext.Provider value={value}>
    {children}
    {toasts.length > 0 && <div className="cx-toasts" role="status" aria-live="polite">{toasts.map(item => <div className="cx-toast" key={item.id}>
      <button type="button" className="cx-toast-body" onClick={() => { item.action?.(); setToasts(previous => previous.filter(entry => entry.id !== item.id)); }}><strong>{item.title}</strong><span>{item.body}</span></button>
      <button type="button" className="icon-button" aria-label="Fechar aviso" onClick={() => setToasts(previous => previous.filter(entry => entry.id !== item.id))}><Glyph name="close" size={16} /></button>
    </div>)}</div>}
    {reporting && <ReportDialog person={reporting.person} messageId={reporting.messageId} onClose={() => setReporting(null)} />}
  </ConnectionsContext.Provider>;
}

function Dialog({ title, onClose, children, className = '' }: { title: string; onClose: () => void; children: ReactNode; className?: string }) {
  return <dialog className={'admin-dialog cx-dialog ' + className} ref={element => { if (element && !element.open) element.showModal(); }} onCancel={onClose} onClose={onClose} aria-label={title}>
    <header><h2>{title}</h2><button type="button" className="button subtle" onClick={onClose}>Fechar</button></header>
    {children}
  </dialog>;
}

const REASONS = [['spam', 'Spam ou propaganda'], ['assedio', 'Assédio ou ameaça'], ['conteudo', 'Conteúdo impróprio'], ['outro', 'Outro motivo']] as const;
function ReportDialog({ person, messageId, onClose }: { person: { id: string; name: string }; messageId?: number; onClose: () => void }) {
  const [reason, setReason] = useState<string>('assedio');
  const [details, setDetails] = useState('');
  const [includeMessage, setIncludeMessage] = useState(Boolean(messageId));
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault(); setState('busy'); setError('');
    try { await jsonApi('/api/reports', 'POST', { userId: person.id, reason, details, messageId: includeMessage && messageId ? messageId : null }); setState('done'); }
    catch (cause) { setError(message(cause)); setState('idle'); }
  }
  return <Dialog title={'Denunciar ' + person.name} onClose={onClose}>
    {state === 'done' ? <><p>Denúncia enviada aos administradores. Se precisar, bloqueie esta pessoa para não receber mais contatos.</p><button className="button primary" onClick={onClose}>Concluir</button></> :
      <form onSubmit={submit} className="cx-form">
        <fieldset className="cx-options"><legend>Motivo</legend>{REASONS.map(([value, label]) => <label key={value}><input type="radio" name="reason" value={value} checked={reason === value} onChange={() => setReason(value)} />{label}</label>)}</fieldset>
        <label>Detalhes (opcional)<textarea maxLength={500} value={details} onChange={event => setDetails(event.target.value)} placeholder="Conte o que aconteceu" /></label>
        {messageId && <label className="cx-check"><input type="checkbox" checked={includeMessage} onChange={event => setIncludeMessage(event.target.checked)} />Anexar o texto desta mensagem à denúncia</label>}
        <small className="field-help">As conversas privadas não ficam visíveis para administradores. Eles verão apenas o que você enviar aqui.</small>
        {error && <p className="error-message" role="alert">{error}</p>}
        <button className="button primary" disabled={state === 'busy'}>{state === 'busy' ? 'Enviando…' : 'Enviar denúncia'}</button>
      </form>}
  </Dialog>;
}

type Tab = 'online' | 'all' | 'pending' | 'blocked' | 'add' | 'privacy';
const TAB_LABEL: Record<Tab, string> = { online: 'Online', all: 'Todos', pending: 'Pendentes', blocked: 'Bloqueados', add: 'Adicionar', privacy: 'Privacidade e status' };
function relativeTime(timestamp: number) {
  const date = new Date(timestamp), now = new Date();
  return date.toDateString() === now.toDateString() ? date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
}

function FriendRow({ person, children }: { person: Person; children: ReactNode }) {
  return <li className="cx-row"><PersonAvatar person={person} /><span className="cx-row-text"><strong>{person.name}</strong><small>{person.status ? STATUS_LABEL[person.status] : person.description || ' '}</small></span><span className="cx-row-actions">{children}</span></li>;
}
function FriendActions({ person }: { person: Person }) {
  const connections = useConnections();
  const calls = usePrivateCall();
  const [error, setError] = useState('');
  const run = (action: () => Promise<unknown>) => { setError(''); void action().catch(cause => setError(message(cause))); };
  return <>
    <button className="cx-round" title={'Mensagem para ' + person.name} aria-label={'Mensagem para ' + person.name} onClick={() => run(() => connections.openConversation(person.id))}><Glyph name="message" size={18} /></button>
    <MenuButton label={'Mais ações para ' + person.name} className="cx-round" items={[
      { label: 'Chamada de voz', disabled: calls.busy, onSelect: () => run(() => calls.startWithUser(person.id, false)) },
      { label: 'Chamada de vídeo', disabled: calls.busy, onSelect: () => run(() => calls.startWithUser(person.id, true)) },
    ]}><Glyph name="more" size={18} /></MenuButton>
    {error && <span className="cx-inline-error" role="alert">{error}</span>}
  </>;
}

function AddFriend() {
  const { user } = useAccount();
  const connections = useConnections();
  const [value, setValue] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); if (!value.trim()) return;
    setBusy(true); setFeedback(null);
    try { const status = await connections.request({ username: value.trim() }); setFeedback({ ok: true, text: status === 'friends' ? 'Vocês agora são amigos!' : 'Solicitação enviada para ' + value.trim() + '.' }); setValue(''); }
    catch (cause) { setFeedback({ ok: false, text: message(cause) }); }
    finally { setBusy(false); }
  }
  return <section className="cx-panel-section">
    <h2>Adicionar amigo</h2>
    <p>Digite o nome de usuário ou o identificador da pessoa. Não é preciso estar no mesmo canal.</p>
    <form className="cx-add" onSubmit={submit}><label className="sr-only" htmlFor="cx-add-input">Nome de usuário ou identificador</label><input id="cx-add-input" value={value} onChange={event => setValue(event.target.value)} placeholder="Nome de usuário ou identificador" maxLength={64} autoComplete="off" /><button className="button primary" disabled={busy || value.trim().length < 2}>{busy ? 'Enviando…' : 'Enviar solicitação'}</button></form>
    {feedback && <p className={feedback.ok ? 'profile-saved' : 'error-message'} role={feedback.ok ? 'status' : 'alert'}>{feedback.text}</p>}
    <div className="cx-my-id"><span><small>Seu identificador</small><code>{user.id}</code></span><button className="button subtle" onClick={() => void navigator.clipboard.writeText(user.id).then(() => setCopied(true)).catch(() => {})}><Glyph name="copy" size={16} />{copied ? 'Copiado' : 'Copiar'}</button></div>
    <p className="field-help">Também é possível abrir o perfil de alguém na lista de membros e tocar em <strong>Adicionar amigo</strong>.</p>
  </section>;
}

function PrivacyPanel() {
  const connections = useConnections();
  const me = connections.data?.me;
  const [error, setError] = useState('');
  const [permission, setPermission] = useState(() => notificationsSupported() ? Notification.permission : 'unsupported');
  if (!me) return null;
  const save = (settings: Partial<Privacy> & { status?: OwnStatus }) => { setError(''); void connections.updateSettings(settings).catch(cause => setError(message(cause))); };
  const group = <K extends keyof Privacy>(field: K, title: string, options: [Privacy[K], string][]) => <fieldset className="cx-options"><legend>{title}</legend>{options.map(([value, label]) => <label key={value}><input type="radio" name={field} checked={me.privacy[field] === value} onChange={() => save({ [field]: value } as Partial<Privacy>)} />{label}</label>)}</fieldset>;
  return <section className="cx-panel-section">
    <label className="cx-status-field">Seu status
      <select value={me.status} onChange={event => save({ status: event.target.value as OwnStatus })}>
        {(['online', 'away', 'busy', 'invisible'] as const).map(value => <option key={value} value={value}>{STATUS_LABEL[value]}</option>)}
      </select>
    </label>
    {group('friendRequests', 'Quem pode enviar solicitações de amizade', [['everyone', 'Todos da comunidade'], ['nobody', 'Ninguém']])}
    {group('messages', 'Quem pode enviar mensagens diretas', [['everyone', 'Todos da comunidade'], ['friends', 'Somente amigos']])}
    {group('calls', 'Quem pode ligar para você', [['friends', 'Somente amigos'], ['everyone', 'Todos da comunidade'], ['nobody', 'Ninguém']])}
    <fieldset className="cx-options"><legend>Notificações do sistema</legend>
      {permission === 'unsupported' ? <p className="field-help">Este navegador não oferece notificações. No iPhone, adicione o site à Tela de Início para recebê-las.</p>
        : permission === 'granted' ? <p className="field-help">Ativadas. Você recebe avisos de mensagens e chamadas enquanto o site estiver aberto, mesmo em outra aba.</p>
          : permission === 'denied' ? <p className="field-help">Bloqueadas pelo navegador. Libere nas configurações do site para receber avisos.</p>
            : <button type="button" className="button subtle" onClick={() => void requestNotifications().then(result => setPermission(result as NotificationPermission))}><Glyph name="bell" size={18} />Ativar notificações</button>}
    </fieldset>
    <ul className="cx-facts">
      <li><Glyph name="shield" size={16} />Administradores da comunidade não têm acesso às conversas e chamadas privadas.</li>
      <li><Glyph name="shield" size={16} />Ninguém vê publicamente com quem você conversa. Chamadas não são gravadas.</li>
    </ul>
    {error && <p className="error-message" role="alert">{error}</p>}
  </section>;
}

export function ConnectionsView({ visible }: { visible: boolean }) {
  const connections = useConnections();
  const { data, active } = connections;
  const [tab, setTab] = useState<Tab>('online');
  const [query, setQuery] = useState('');
  const [mobilePane, setMobilePane] = useState(false);
  const [error, setError] = useState('');
  const region = useRef<HTMLElement>(null);
  const showPane = Boolean(active) || mobilePane;
  useEffect(() => { if (visible) region.current?.focus({ preventScroll: true }); }, [visible]);
  // No celular, o painel anterior some. Move o foco para o painel visível.
  useEffect(() => {
    if (!visible || !window.matchMedia('(max-width: 767px)').matches) return;
    const target = showPane ? region.current?.querySelector<HTMLElement>('.cx-pane .cx-back') : region.current;
    target?.focus({ preventScroll: true });
  }, [visible, showPane]);
  const match = (person: Person) => person.name.toLocaleLowerCase('pt-BR').includes(query.trim().toLocaleLowerCase('pt-BR'));
  const friends = (data?.friends ?? []).filter(item => match(item.user)).sort((a, b) => a.user.name.localeCompare(b.user.name, 'pt-BR'));
  const online = friends.filter(item => item.user.status && item.user.status !== 'offline');
  const conversations = (data?.conversations ?? []).filter(item => match(item.user));
  const pendingCount = data?.incoming.length ?? 0;
  const run = (action: () => Promise<unknown>) => { setError(''); void action().catch(cause => setError(message(cause))); };
  const choose = (next: Tab) => { setTab(next); connections.closeConversation(); setMobilePane(true); };
  if (!data) return <section className="connections-view cx-empty-state" hidden={!visible} aria-label="Conexões"><Glyph name="link2" size={34} /><h2>Conexões</h2><p role="status">{connections.error || 'Carregando suas conexões…'}</p>{connections.error && <button className="button subtle" onClick={() => void connections.refresh()}>Tentar novamente</button>}</section>;
  return <section ref={region} tabIndex={-1} className={'connections-view ' + (showPane ? 'pane-open' : '')} hidden={!visible} aria-label="Conexões">
    <aside className="cx-rail" aria-label="Amigos e conversas">
      <div className="cx-rail-head">
        <h1>Conexões</h1>
        <div className="cx-rail-actions">
          <button className="cx-round" type="button" onClick={() => choose('add')} title="Adicionar amigo" aria-label="Adicionar amigo"><Glyph name="plus" size={19} /></button>
          <MenuButton label="Mais opções de Conexões" className="cx-round" items={[
            { label: TAB_LABEL.privacy, onSelect: () => choose('privacy') },
            { label: TAB_LABEL.blocked, onSelect: () => choose('blocked') },
          ]}><Glyph name="more" size={19} /></MenuButton>
        </div>
      </div>
      <div className="cx-search"><Glyph name="search" size={17} /><label className="sr-only" htmlFor="cx-search">Pesquisar amigos e conversas</label><input id="cx-search" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Buscar amigos e conversas" /></div>
      <nav className="cx-tabs" aria-label="Amigos">{(['online', 'all', 'pending'] as const).map(value => <button key={value} className="cx-tab" aria-pressed={!active && tab === value} onClick={() => choose(value)}>{TAB_LABEL[value]}{value === 'online' && <span>{online.length}</span>}{value === 'all' && <span>{friends.length}</span>}{value === 'pending' && pendingCount > 0 && <span className="cx-count">{pendingCount}</span>}</button>)}</nav>
      <h2 className="sidebar-section-label cx-rail-label">CONVERSAS RECENTES <span>{conversations.length}</span></h2>
      {conversations.length ? <ul className="cx-conversations">{conversations.map(item => <li key={item.id}><button className={'cx-conversation ' + (active?.id === item.id ? 'active' : '')} aria-current={active?.id === item.id ? 'page' : undefined} onClick={() => connections.openExisting(item)}>
        <PersonAvatar person={item.user} />
        <span className="cx-conversation-text"><strong>{item.user.name}</strong><small>{item.lastMessage ? (item.lastMessage.mine ? 'Você: ' : '') + (item.lastMessage.attachment ? 'Anexo' : channelLabel(item.lastMessage.text)) : 'Sem mensagens'}</small></span>
        <span className="cx-conversation-meta">{item.lastMessage && <time>{relativeTime(item.lastMessage.timestamp)}</time>}{item.muted ? <Glyph name="bellOff" size={14} label="Silenciada" /> : item.unread > 0 && <span className="cx-count" aria-label={item.unread + ' não lidas'}>{item.unread > 99 ? '99+' : item.unread}</span>}</span>
      </button></li>)}</ul> : <p className="sidebar-empty">{query ? 'Nada encontrado.' : 'Suas conversas privadas aparecem aqui.'}</p>}
      {!connections.live && <p className="cx-live-note" role="status">Atualização em tempo real indisponível. Sincronizando a cada poucos segundos.</p>}
    </aside>
    <div className="cx-pane">
      {active ? <DirectChat key={active.id} conversation={active} visible={visible} onBack={() => { connections.closeConversation(); setMobilePane(false); }} /> : <div className="cx-hub">
        <header className="cx-hub-head"><button className="icon-button cx-back" onClick={() => setMobilePane(false)} aria-label="Voltar para a lista"><Glyph name="back" /></button><h2>{TAB_LABEL[tab]}</h2></header>
        {error && <p className="error-message" role="alert">{error}</p>}
        {tab === 'add' && <AddFriend />}
        {tab === 'privacy' && <PrivacyPanel />}
        {(tab === 'online' || tab === 'all') && ((tab === 'online' ? online : friends).length
          ? <ul className="cx-list">{(tab === 'online' ? online : friends).map(item => <FriendRow key={item.user.id} person={item.user}><FriendActions person={item.user} /></FriendRow>)}</ul>
          : <div className="cx-empty"><Glyph name="link2" size={30} /><p>{tab === 'online' ? 'Nenhum amigo online agora.' : 'Você ainda não adicionou amigos.'}</p><button className="button subtle" onClick={() => setTab('add')}>Adicionar amigo</button></div>)}
        {tab === 'pending' && <>{data.incoming.length > 0 && <><h3 className="sidebar-section-label">RECEBIDAS <span>{data.incoming.length}</span></h3><ul className="cx-list">{data.incoming.map(item => <FriendRow key={item.user.id} person={item.user}><button className="cx-round accept" aria-label={'Aceitar ' + item.user.name} title="Aceitar" onClick={() => run(() => connections.accept(item.user.id))}><Glyph name="check" size={18} /></button><button className="cx-round" aria-label={'Recusar ' + item.user.name} title="Recusar" onClick={() => run(() => connections.dismiss(item.user.id))}><Glyph name="close" size={18} /></button></FriendRow>)}</ul></>}
          {data.outgoing.length > 0 && <><h3 className="sidebar-section-label">ENVIADAS <span>{data.outgoing.length}</span></h3><ul className="cx-list">{data.outgoing.map(item => <FriendRow key={item.user.id} person={item.user}><button className="button subtle" onClick={() => run(() => connections.dismiss(item.user.id))}>Cancelar</button></FriendRow>)}</ul></>}
          {!data.incoming.length && !data.outgoing.length && <div className="cx-empty"><Glyph name="bell" size={30} /><p>Nenhuma solicitação pendente.</p></div>}</>}
        {tab === 'blocked' && (data.blocked.length ? <ul className="cx-list">{data.blocked.map(person => <FriendRow key={person.id} person={person}><button className="button subtle" onClick={() => run(() => connections.unblock(person.id))}>Desbloquear</button></FriendRow>)}</ul> : <div className="cx-empty"><Glyph name="block" size={30} /><p>Ninguém bloqueado.</p></div>)}
      </div>}
    </div>
  </section>;
}

export function ConnectionsBadge() {
  const { unread } = useConnections();
  return unread ? <span className="cx-count cx-nav-count channel-badge" aria-label={unread + ' novidades'}>{unread > 99 ? '99+' : unread}</span> : null;
}
