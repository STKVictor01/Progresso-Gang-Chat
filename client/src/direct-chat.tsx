import { MenuButton } from './menu';
import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api } from './api';
import { useAccount } from './accounts';
import { usePresence } from './presence';
import { FileAttachment, ImageAttachment, MB, isImageFile, requestError } from './attachments';
import type { Attachment } from './attachments';
import { STATUS_LABEL, useConnections } from './connections-context';
import type { Conversation } from './connections-context';
import { usePrivateCall } from './private-call-context';
import { PersonAvatar } from './person-avatar';
import { Glyph } from './glyphs';
import { GiphyMessage, LinkedMessage } from './channel-chat';
import { useChatMentions } from './channel-mentions';
import { channelLabel } from './channel-refs';
import { GifPicker } from './gif-picker';
import type { GifResult } from './gif-picker';
import { gifId, gifMessage } from './giphy';

type Reply = { id: number; name?: string; text?: string; user_id?: string | null; deleted: boolean };
type DirectMessage = { id: number; name: string; text: string; timestamp: number; user_id: string | null; edited_at: number | null; reply?: Reply | null; canEdit: boolean; canDelete: boolean; attachments?: Attachment[] };
type PendingFile = { id: string; file: File; preview: string | null };
const EMOJIS = ['😀', '😂', '🥲', '😍', '😎', '🤔', '😴', '😭', '😡', '🥳', '👍', '👎', '👏', '🙏', '💪', '🤝', '❤️', '🔥', '✨', '🎉', '💯', '👀', '🎮', '🎧', '🍕', '🍻', '⚽', '🚀', '✅', '❌', '😅', '🤣', '😏', '🙄', '😬', '🤯', '🥶', '🤡', '💀', '☕'];
const merge = (previous: DirectMessage[], incoming: DirectMessage[], removed: number[] = []) => [...new Map([...previous.filter(item => !removed.includes(item.id)).map(item => item.reply && removed.includes(item.reply.id) ? { ...item, reply: { id: item.reply.id, deleted: true } } : item), ...incoming].map(item => [item.id, item])).values()].sort((a, b) => a.id - b.id);
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
function dayLabel(timestamp: number) {
  const date = new Date(timestamp), today = new Date(), yesterday = new Date(Date.now() - 86400000);
  if (date.toDateString() === today.toDateString()) return 'Hoje';
  if (date.toDateString() === yesterday.toDateString()) return 'Ontem';
  return date.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });
}

function MessageMenu({ message, mine, onReply, onEdit, onDelete, onReport }: { message: DirectMessage; mine: boolean; onReply: () => void; onEdit: () => void; onDelete: () => void; onReport: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  function toggle(event: React.MouseEvent<HTMLButtonElement>) {
    const panel = menu.current; if (!panel) return;
    if (panel.matches(':popover-open')) { panel.hidePopover(); return; }
    const rect = event.currentTarget.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(rect.right - 190, window.innerWidth - 198)) + 'px';
    panel.style.top = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 170)) + 'px';
    panel.showPopover();
  }
  const item = (label: string, action: () => void) => <button role="menuitem" onClick={() => { menu.current?.hidePopover(); action(); }}>{label}</button>;
  return <>
    <button className="message-options-trigger" onClick={toggle} aria-label={'Opções da mensagem de ' + message.name} title="Mais opções" aria-haspopup="menu"><Glyph name="more" size={18} /></button>
    {createPortal(<div className="message-options-popover" ref={menu} popover="auto" role="menu" aria-label="Opções da mensagem">{item('Responder', onReply)}{mine && message.canEdit && item('Editar', onEdit)}{mine && message.canDelete && item('Excluir mensagem', onDelete)}{!mine && item('Denunciar mensagem', onReport)}</div>, document.body)}
  </>;
}

export function DirectChat({ conversation, visible, onBack }: { conversation: Conversation; visible: boolean; onBack: () => void }) {
  const { user } = useAccount();
  const { showProfile, profiles } = usePresence();
  const ownAvatar = profiles.find(person => person.id === user.id)?.avatarUrl ?? null;
  const connections = useConnections();
  const calls = usePrivateCall();
  const inputId = useId();
  const peer = conversation.user;
  const channel = 'dm:' + conversation.id;
  const [messages, setMessages] = useState<DirectMessage[]>([]);
  const [status, setStatus] = useState('Carregando conversa…');
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [peerRead, setPeerRead] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState(() => { try { return sessionStorage.getItem('pg-dm-draft-' + conversation.id) || ''; } catch { return ''; } });
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [replyTo, setReplyTo] = useState<DirectMessage | null>(null);
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [sendingGif, setSendingGif] = useState(false);
  // Mensagem original destacada ao clicar numa resposta.
  const [highlighted, setHighlighted] = useState<number | null>(null);
  const highlightTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(highlightTimer.current), []);
  const [viewer, setViewer] = useState<{ source: string; attachment: Attachment } | null>(null);
  const [reducedMotion] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const cursor = useRef(0), hydrated = useRef(false), readUpTo = useRef(0), lastTyping = useRef(0);
  const pending = useRef<{ signature: string; id: string } | null>(null);
  const uploaded = useRef(new Set<string>());
  const scroller = useRef<HTMLDivElement>(null), bottom = useRef<HTMLDivElement>(null), atBottom = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null), fileInput = useRef<HTMLInputElement>(null), dialog = useRef<HTMLDialogElement>(null);
  const mentions = useChatMentions(draft, setDraft, textarea);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const filesRef = useRef<PendingFile[]>([]);

  const sync = useCallback(async (signal?: AbortSignal) => {
    try {
      const query = hydrated.current ? '?since=' + cursor.current : '';
      const response = await api('/api/dm/conversations/' + conversation.id + '/messages' + query, { signal, cache: 'no-store' });
      if (!response.ok) throw Error(await requestError(response, 'Conversa indisponível.'));
      const data = await response.json() as { messages: DirectMessage[]; deletedIds?: number[]; cursor: number; hasMore?: boolean; peerLastRead?: number };
      if (signal?.aborted) return;
      if (!hydrated.current) { setHasMore(Boolean(data.hasMore)); setPeerRead(data.peerLastRead ?? 0); }
      hydrated.current = true; cursor.current = data.cursor; setLoaded(true);
      if (data.messages.length || data.deletedIds?.length) setMessages(previous => merge(previous, data.messages, data.deletedIds));
      setStatus('Conversa privada · só vocês dois veem');
    } catch (cause) { if (!signal?.aborted) setStatus(cause instanceof Error && cause.name === 'Error' ? cause.message : 'Sem conexão. Tentando reconectar…'); }
  }, [conversation.id]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const loop = async () => { await sync(controller.signal); if (!controller.signal.aborted) timer = setTimeout(loop, connections.live ? 15000 : 2500); };
    void loop();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sync, connections.live]);
  useEffect(() => connections.subscribe(event => {
    if (event.data.conversationId !== conversation.id) return;
    if (event.type === 'dm' || event.type === 'dm-update') void sync();
    if (event.type === 'peer-read') setPeerRead(previous => Math.max(previous, Number(event.data.messageId) || 0));
    if (event.type === 'typing') { setTyping(true); clearTimeout(typingTimer.current); typingTimer.current = setTimeout(() => setTyping(false), 6000); }
    if (event.type === 'dm') { clearTimeout(typingTimer.current); setTyping(false); }
  }), [connections, conversation.id, sync]);
  useEffect(() => () => clearTimeout(typingTimer.current), []);
  useEffect(() => { try { sessionStorage.setItem('pg-dm-draft-' + conversation.id, draft); } catch { /* Rascunho opcional. */ } }, [draft, conversation.id]);
  useEffect(() => { filesRef.current = files; }, [files]);
  useEffect(() => () => filesRef.current.forEach(item => item.preview && URL.revokeObjectURL(item.preview)), []);
  useEffect(() => { if (visible && atBottom.current) bottom.current?.scrollIntoView({ block: 'nearest' }); }, [messages.length, visible, typing]);
  useEffect(() => { if (viewer && dialog.current && !dialog.current.open) dialog.current.showModal(); if (!viewer && dialog.current?.open) dialog.current.close(); }, [viewer]);
  // Marca como lida a última mensagem recebida enquanto a conversa está visível.
  useEffect(() => {
    const latest = messages.at(-1)?.id ?? 0;
    if (!visible || !latest || latest <= readUpTo.current) return;
    const mark = () => {
      if (document.visibilityState !== 'visible' || latest <= readUpTo.current) return;
      readUpTo.current = latest;
      void api('/api/dm/conversations/' + conversation.id + '/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messageId: latest }) }).catch(() => { readUpTo.current = 0; });
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [messages, visible, conversation.id]);

  function notifyTyping() {
    if (Date.now() - lastTyping.current < 3000 || !conversation.canMessage) return;
    lastTyping.current = Date.now();
    void api('/api/dm/conversations/' + conversation.id + '/typing', { method: 'POST' }).catch(() => {});
  }
  function addFiles(incoming: File[]) {
    if (sending) return;
    const accepted: PendingFile[] = [], errors: string[] = [];
    for (const file of incoming) {
      if (file.size > 100 * MB) { errors.push('Cada arquivo pode ter até 100 MB.'); continue; }
      if (files.length + accepted.length >= 4) { errors.push('Envie até quatro anexos por mensagem.'); break; }
      accepted.push({ id: crypto.randomUUID(), file, preview: isImageFile(file) ? URL.createObjectURL(file) : null });
    }
    setError([...new Set(errors)].join(' ')); setFiles(previous => [...previous, ...accepted]);
  }
  function removeFile(id: string) { const item = files.find(file => file.id === id); if (item?.preview) URL.revokeObjectURL(item.preview); uploaded.current.delete(id); setFiles(previous => previous.filter(file => file.id !== id)); }
  function insertEmoji(emoji: string) {
    const element = textarea.current, start = element?.selectionStart ?? draft.length, end = element?.selectionEnd ?? draft.length;
    const next = draft.slice(0, start) + emoji + draft.slice(end);
    setDraft(next); setEmojiOpen(false);
    requestAnimationFrame(() => { element?.focus(); element?.setSelectionRange(start + emoji.length, start + emoji.length); });
  }
  // Leva até a mensagem respondida e a destaca por alguns segundos.
  function jumpTo(id: number) {
    const target = document.getElementById('dm-message-' + id);
    if (!target) { setError('A mensagem original está mais acima. Use "Carregar mensagens anteriores".'); return; }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    target.focus({ preventScroll: true });
    setHighlighted(id); window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setHighlighted(current => current === id ? null : current), 2600);
  }
  async function sendGif(gif: GifResult) {
    if (sendingGif) return;
    setSendingGif(true); setError('');
    try {
      const response = await api('/api/dm/conversations/' + conversation.id + '/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: gifMessage(gif.id), clientId: crypto.randomUUID(), attachmentIds: [], replyTo: replyTo?.id ?? null }) });
      if (!response.ok) throw Error(await requestError(response, 'Não foi possível enviar o GIF.'));
      const sent = await response.json() as DirectMessage;
      setMessages(previous => merge(previous, [sent])); setReplyTo(null); atBottom.current = true; setGifOpen(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Não foi possível enviar o GIF.'); }
    finally { setSendingGif(false); }
  }
  async function send(event?: FormEvent) {
    event?.preventDefault();
    const text = mentions.serialize(draft.trim());
    if ((!text && !files.length) || sending) return;
    if (text.length > 2000) { setError('A mensagem com menções precisa ter até 2000 caracteres. Encurte o texto e tente novamente.'); return; }
    setSending(true); setError('');
    const signature = JSON.stringify({ text, replyTo: replyTo?.id ?? null, ids: files.map(item => item.id) });
    if (pending.current?.signature !== signature) pending.current = { signature, id: crypto.randomUUID() };
    try {
      for (let index = 0; index < files.length; index++) {
        const item = files[index]; setProgress('Enviando anexo ' + (index + 1) + ' de ' + files.length + '…');
        if (uploaded.current.has(item.id)) continue;
        const response = await api('/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-upload-id': item.id, 'x-upload-channel': channel, 'x-upload-name': encodeURIComponent(item.file.name) }, body: item.file, signal: AbortSignal.timeout(600000) });
        if (!response.ok) throw Error(await requestError(response, 'Não foi possível enviar o anexo.'));
        uploaded.current.add(item.id);
      }
      setProgress('Enviando…');
      const response = await api('/api/dm/conversations/' + conversation.id + '/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, clientId: pending.current.id, attachmentIds: files.map(item => item.id), replyTo: replyTo?.id ?? null }) });
      if (!response.ok) throw Error(await requestError(response, 'Não foi possível enviar. Tente novamente.'));
      const sent = await response.json() as DirectMessage;
      setMessages(previous => merge(previous, [sent]));
      files.forEach(item => item.preview && URL.revokeObjectURL(item.preview));
      setFiles([]); uploaded.current.clear(); setDraft(''); setReplyTo(null); pending.current = null; atBottom.current = true;
    } catch (cause) { setError(cause instanceof Error && cause.name === 'Error' ? cause.message : 'A conexão falhou. Sua mensagem continua aqui para tentar novamente.'); }
    finally { setSending(false); setProgress(''); }
  }
  async function saveEdit() {
    if (!editing) return;
    const text = mentions.serialize(editing.text);
    if (text.trim().length > 2000) { setError('A mensagem com menções precisa ter até 2000 caracteres. Encurte o texto e tente novamente.'); return; }
    try {
      const response = await api('/api/dm/messages/' + editing.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
      if (!response.ok) throw Error(await requestError(response, 'Não foi possível editar.'));
      const updated = await response.json() as DirectMessage;
      setMessages(previous => merge(previous, [updated])); setEditing(null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Não foi possível editar.'); }
  }
  async function remove(message: DirectMessage) {
    if (!window.confirm('Excluir esta mensagem e seus anexos para os dois?')) return;
    try {
      const response = await api('/api/dm/messages/' + message.id, { method: 'DELETE' });
      if (!response.ok) throw Error(await requestError(response, 'Não foi possível excluir.'));
      setMessages(previous => merge(previous, [], [message.id]));
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Não foi possível excluir.'); }
  }
  async function older() {
    if (!messages.length || loadingOlder) return;
    setLoadingOlder(true); const previousHeight = scroller.current?.scrollHeight ?? 0;
    try {
      const response = await api('/api/dm/conversations/' + conversation.id + '/messages?before=' + messages[0].id);
      if (!response.ok) throw Error();
      const data = await response.json() as { messages: DirectMessage[]; hasMore: boolean };
      atBottom.current = false; setMessages(previous => merge(previous, data.messages)); setHasMore(data.hasMore);
      requestAnimationFrame(() => { if (scroller.current) scroller.current.scrollTop += scroller.current.scrollHeight - previousHeight; });
    } catch { setError('Não foi possível carregar mensagens anteriores.'); } finally { setLoadingOlder(false); }
  }
  function startCall(video: boolean) { setError(''); void calls.start(conversation.id, video).catch(cause => setError(cause instanceof Error ? cause.message : 'Não foi possível ligar.')); }
  function editorKey(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Escape') { event.preventDefault(); setEditing(null); }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void saveEdit(); }
  }
  const lastMine = [...messages].reverse().find(item => item.user_id === user.id);
  const inThisCall = calls.call?.conversationId === conversation.id;

  return <section className="cx-chat" aria-label={'Conversa com ' + peer.name}>
    <header className="cx-chat-head">
      <button className="icon-button cx-back" onClick={onBack} aria-label="Voltar para as conexões"><Glyph name="back" /></button>
      <button className="cx-chat-peer" onClick={() => showProfile(peer.id)} aria-label={'Ver perfil de ' + peer.name}><PersonAvatar person={peer} /><span><strong>{peer.name}</strong><small>{typing ? 'digitando…' : peer.status ? STATUS_LABEL[peer.status] : 'Conversa privada'}</small></span></button>
      <div className="cx-chat-actions">
        <button className="cx-round" onClick={() => startCall(false)} disabled={!conversation.canCall || calls.busy} title={conversation.canCall ? 'Chamada de voz' : 'Esta pessoa não recebe suas chamadas'} aria-label="Iniciar chamada de voz"><Glyph name="phone" size={19} /></button>
        <button className="cx-round" onClick={() => startCall(true)} disabled={!conversation.canCall || calls.busy} title={conversation.canCall ? 'Chamada de vídeo' : 'Esta pessoa não recebe suas chamadas'} aria-label="Iniciar chamada de vídeo"><Glyph name="video" size={19} /></button>
        <MenuButton label="Mais opções da conversa" className="cx-round" items={[
          { label: conversation.muted ? 'Reativar notificações' : 'Silenciar conversa', onSelect: () => void connections.mute(conversation.id, !conversation.muted).catch(() => setError('Não foi possível alterar o silenciamento.')) },
          { label: 'Ver perfil e opções de segurança', onSelect: () => showProfile(peer.id) },
        ]}><Glyph name="more" size={19} /></MenuButton>
      </div>
    </header>
    {inThisCall && calls.call?.state === 'active' && <p className="cx-call-banner" role="status"><Glyph name="phone" size={16} />Chamada em andamento com {peer.name}</p>}
    <div className="public-messages cx-messages" ref={scroller} onScroll={() => { const element = scroller.current; if (element) atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 100; }} role="log" aria-label={'Mensagens com ' + peer.name} aria-live="polite">
      {hasMore && <button className="button subtle load-history" disabled={loadingOlder} onClick={() => void older()}>{loadingOlder ? 'Carregando…' : 'Carregar mensagens anteriores'}</button>}
      {!messages.length && loaded && <div className="cx-chat-intro"><PersonAvatar person={peer} size="lg" /><h2>{peer.name}</h2><p>Este é o começo da conversa privada de vocês. Ela não aparece em canais nem para administradores.</p></div>}
      {messages.map((message, index) => {
        const previous = messages[index - 1];
        const mine = message.user_id === user.id;
        const grouped = previous && previous.user_id === message.user_id && message.timestamp - previous.timestamp < 300000 && sameDay(previous.timestamp, message.timestamp) && !message.reply;
        return <Fragment key={message.id}>
          {(!previous || !sameDay(previous.timestamp, message.timestamp)) && <div className="cx-day" role="separator"><span>{dayLabel(message.timestamp)}</span></div>}
          <article id={'dm-message-' + message.id} tabIndex={-1} className={'public-message cx-message ' + (mine ? 'mine ' : '') + (grouped ? 'grouped' : '') + (highlighted === message.id ? ' is-reply-target' : '')}>
            {grouped ? <span className="cx-message-gutter" aria-hidden="true" /> : <PersonAvatar person={mine ? { name: user.name, avatarUrl: ownAvatar } : peer} size="sm" showStatus={false} />}
            <div>
              <header className={grouped ? 'sr-only' : ''}><strong>{mine ? 'Você' : peer.name}</strong><time dateTime={new Date(message.timestamp).toISOString()}>{new Date(message.timestamp).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</time></header>
              <div className="cx-message-tools"><MessageMenu message={message} mine={mine} onReply={() => { setReplyTo(message); textarea.current?.focus(); }} onEdit={() => setEditing({ id: message.id, text: message.text })} onDelete={() => void remove(message)} onReport={() => connections.report({ id: peer.id, name: peer.name }, message.id)} /></div>
              {message.reply && <button type="button" className="reply-reference" disabled={message.reply.deleted} title={message.reply.deleted ? undefined : 'Ir para a mensagem original'} onClick={() => { if (message.reply && !message.reply.deleted) jumpTo(message.reply.id); }}>{message.reply.deleted ? 'Mensagem excluída' : <><strong>{message.reply.user_id === user.id ? 'Você' : peer.name}</strong><span>{gifId(message.reply.text || '') ? 'GIF do GIPHY' : channelLabel(message.reply.text || '') || 'Anexo'}</span></>}</button>}
              {editing?.id === message.id ? <div className="cx-edit"><label className="sr-only" htmlFor={'edit-' + message.id}>Editar mensagem</label><textarea id={'edit-' + message.id} autoFocus value={editing.text} maxLength={2000} onChange={event => setEditing({ id: message.id, text: event.target.value })} onKeyDown={editorKey} /><div><button className="button subtle" onClick={() => setEditing(null)}>Cancelar</button><button className="button primary" onClick={() => void saveEdit()}>Salvar</button></div><small>Enter salva · Esc cancela</small></div>
                : message.text && (gifId(message.text) ? <GiphyMessage id={gifId(message.text)!} reducedMotion={reducedMotion} /> : <><LinkedMessage text={message.text} mark={value => value} />{message.edited_at && <small className="cx-edited" title={'Editada em ' + new Date(message.edited_at).toLocaleString('pt-BR')}>(editada)</small>}</>)}
              {!!message.attachments?.length && <div className="message-media">{message.attachments.map(attachment => attachment.mime.startsWith('image/') ? <ImageAttachment key={attachment.id} attachment={attachment} author={mine ? user.name : peer.name} reducedMotion={reducedMotion} onOpen={(source, item) => setViewer({ source, attachment: item })} /> : <FileAttachment key={attachment.id} attachment={attachment} />)}</div>}
              {mine && message.id === lastMine?.id && peerRead >= message.id && <small className="cx-seen">Visto</small>}
            </div>
          </article>
        </Fragment>;
      })}
      {typing && <p className="cx-typing" role="status"><span aria-hidden="true"><i /><i /><i /></span>{peer.name} está digitando…</p>}
      <div ref={bottom} />
    </div>
    <div className="public-compose cx-compose">
      {!conversation.canMessage ? <p className="cx-compose-blocked" role="status"><Glyph name="shield" size={18} />Não é possível enviar mensagens nesta conversa no momento.</p> : <>
        {replyTo && <div className="reply-compose"><span>Respondendo a <strong>{replyTo.user_id === user.id ? 'você' : peer.name}</strong><small>{channelLabel(replyTo.text) || 'Anexo'}</small></span><button type="button" className="button subtle" onClick={() => setReplyTo(null)} aria-label="Cancelar resposta">×</button></div>}
        {files.length > 0 && <div className="pending-attachments" aria-label="Anexos antes do envio">{files.map(item => <div className="pending-attachment" key={item.id}>{item.preview ? <img src={item.preview} alt={'Prévia de ' + item.file.name} /> : <span className="pending-file-icon" aria-hidden="true"><Glyph name="clip" /></span>}<span>{item.file.name}</span><button className="icon-button" disabled={sending} aria-label={'Remover anexo ' + item.file.name} onClick={() => removeFile(item.id)}>×</button></div>)}</div>}
        {emojiOpen && <div className="cx-emoji" role="group" aria-label="Emojis">{EMOJIS.map(emoji => <button key={emoji} type="button" onClick={() => insertEmoji(emoji)} aria-label={'Inserir ' + emoji}>{emoji}</button>)}</div>}
        {mentions.list}
        <form className="cx-compose-row" onSubmit={send} onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => { event.preventDefault(); addFiles(Array.from(event.dataTransfer.files)); }}>
          <input ref={fileInput} type="file" multiple hidden onChange={event => { addFiles(Array.from(event.target.files || [])); event.target.value = ''; }} />
          <button type="button" className="cx-round" disabled={sending || files.length >= 4} onClick={() => fileInput.current?.click()} aria-label="Anexar imagem ou arquivo" title="Anexar (até 100 MB)"><Glyph name="clip" size={19} /></button>
          <label className="sr-only" htmlFor={inputId}>Mensagem para {peer.name}</label>
          <textarea ref={textarea} id={inputId} aria-autocomplete="list" aria-controls={mentions.listId} aria-activedescendant={mentions.currentOption} rows={1} value={draft} maxLength={2000} disabled={sending} placeholder="Mensagem…" onPaste={event => { const pasted = Array.from(event.clipboardData.files); if (pasted.length) { event.preventDefault(); addFiles(pasted); } }} onChange={event => { setDraft(event.target.value); mentions.resetAt(event.target.selectionStart); if (event.target.value) notifyTyping(); }} onSelect={event => mentions.setCaret(event.currentTarget.selectionStart)} onKeyDown={event => { if (mentions.onKeyDown(event)) return; if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
          <button type="button" className="cx-round" aria-expanded={emojiOpen} onClick={() => setEmojiOpen(!emojiOpen)} aria-label="Escolher emoji" title="Emojis"><Glyph name="smile" size={19} /></button>
          <button type="button" className="cx-round cx-gif" disabled={sending || sendingGif} onClick={() => setGifOpen(true)} aria-label="Enviar GIF da biblioteca" title="GIFs" aria-haspopup="dialog"><span className="gif-button-badge" aria-hidden="true">GIF</span></button>
          <button className="cx-send" type="submit" disabled={sending || (!draft.trim() && !files.length)} aria-label="Enviar mensagem"><Glyph name="send" size={19} /></button>
        </form>
      </>}
      <p className="chat-sync" role="status">{sending ? progress : status}</p>
      {gifOpen && <GifPicker busy={sendingGif} onPick={gif => void sendGif(gif)} onClose={() => { if (!sendingGif) setGifOpen(false); }} />}
      {error && <p className="error-message" role="alert">{error}</p>}
    </div>
    <dialog className="image-dialog" ref={dialog} onCancel={() => setViewer(null)} onClose={() => setViewer(null)} onClick={event => { if (event.target === event.currentTarget) setViewer(null); }} aria-label="Imagem ampliada">{viewer && <><button className="button subtle image-dialog-close" onClick={() => setViewer(null)}>Fechar imagem</button><img src={viewer.source} alt="Imagem ampliada" /></>}</dialog>
  </section>;
}
