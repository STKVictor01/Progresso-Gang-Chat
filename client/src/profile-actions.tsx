import { useCallback, useEffect, useState } from 'react';
import { jsonApi } from './api';
import { STATUS_LABEL, useConnections } from './connections-context';
import type { Relation } from './connections-context';
import { Glyph } from './glyphs';

const message = (cause: unknown) => cause instanceof Error ? cause.message : 'Não foi possível concluir. Tente novamente.';

// Opções exibidas ao abrir o perfil de alguém em qualquer parte do site (lista de membros, chat, chamada).
export function ProfileActions({ userId, name, onDone }: { userId: string; name: string; onDone: () => void }) {
  const connections = useConnections();
  const [relation, setRelation] = useState<Relation | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { setRelation(await jsonApi('/api/relations/' + encodeURIComponent(userId))); } catch (cause) { setError(message(cause)); } }, [userId]);
  useEffect(() => { const timer = setTimeout(() => void load(), 0); return () => clearTimeout(timer); }, [load, connections.data]);
  async function run(action: () => Promise<unknown>, close = false) {
    setBusy(true); setError('');
    try { await action(); if (close) onDone(); else await load(); } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  }
  if (connections.data === null && connections.error) return <p className="field-help">{connections.error}</p>;
  if (!relation) return error ? <p className="error-message" role="alert">{error}</p> : <p className="field-help" role="status">Carregando opções…</p>;
  return <div className="cx-profile-actions">
    {relation.status && <p className="cx-profile-status"><i className={'cx-status cx-status-' + relation.status} />{STATUS_LABEL[relation.status]}</p>}
    <div className="cx-action-row">
      {relation.canMessage && !relation.blocked && <button className="button primary" disabled={busy} onClick={() => void run(() => connections.openConversation(userId), true)}><Glyph name="message" size={18} />Enviar mensagem</button>}
      {relation.friend === 'none' && relation.canRequest && <button className="button subtle" disabled={busy} onClick={() => void run(() => connections.request({ userId }))}><Glyph name="plus" size={18} />Adicionar amigo</button>}
      {relation.friend === 'outgoing' && <button className="button subtle" disabled={busy} onClick={() => void run(() => connections.dismiss(userId))}>Cancelar solicitação</button>}
      {relation.friend === 'incoming' && <><button className="button subtle" disabled={busy} onClick={() => void run(() => connections.accept(userId))}><Glyph name="check" size={18} />Aceitar amizade</button><button className="button subtle" disabled={busy} onClick={() => void run(() => connections.dismiss(userId))}>Recusar</button></>}
      {relation.friend === 'friends' && <span className="cx-badge"><Glyph name="link2" size={16} />Vocês são amigos</span>}
    </div>
    <div className="cx-action-row cx-secondary-actions">
      {relation.friend === 'friends' && <button className="button subtle" disabled={busy} onClick={() => { if (window.confirm('Remover ' + name + ' dos seus amigos?')) void run(() => connections.removeFriend(userId)); }}>Remover amizade</button>}
      {relation.blocked
        ? <button className="button subtle" disabled={busy} onClick={() => void run(() => connections.unblock(userId))}>Desbloquear</button>
        : <button className="button subtle danger" disabled={busy} onClick={() => { if (window.confirm('Bloquear ' + name + '? Vocês não poderão trocar mensagens, chamadas ou solicitações.')) void run(() => connections.block(userId)); }}><Glyph name="block" size={18} />Bloquear</button>}
      <button className="button subtle" disabled={busy} onClick={() => { connections.report({ id: userId, name }); onDone(); }}><Glyph name="flag" size={18} />Denunciar</button>
    </div>
    {!relation.canMessage && !relation.blocked && <small className="field-help">Esta pessoa só recebe mensagens de amigos.</small>}
    {error && <p className="error-message" role="alert">{error}</p>}
  </div>;
}
