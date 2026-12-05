import { useCallback, useEffect, useState } from 'react';
import { jsonApi } from './api';
import { STATUS_LABEL, useConnections } from './connections-context';
import type { Relation } from './connections-context';
import { Glyph } from './glyphs';
import { MenuButton } from './menu';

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
    <div className="cx-action-row" role="group" aria-label={'Ações para ' + name}>
      {relation.canMessage && !relation.blocked && <button className="cx-round cx-profile-message" title="Enviar mensagem" aria-label="Enviar mensagem" disabled={busy} onClick={() => void run(() => connections.openConversation(userId), true)}><Glyph name="message" size={20} /></button>}
      {relation.friend === 'none' && relation.canRequest && <button className="cx-round" title="Adicionar amigo" aria-label="Adicionar amigo" disabled={busy} onClick={() => void run(() => connections.request({ userId }))}><Glyph name="plus" size={20} /></button>}
      {relation.friend === 'outgoing' && <button className="cx-round" title="Cancelar solicitação de amizade" aria-label="Cancelar solicitação de amizade" disabled={busy} onClick={() => void run(() => connections.dismiss(userId))}><Glyph name="close" size={20} /></button>}
      {relation.friend === 'incoming' && <>
        <button className="cx-round accept" title="Aceitar amizade" aria-label="Aceitar amizade" disabled={busy} onClick={() => void run(() => connections.accept(userId))}><Glyph name="check" size={20} /></button>
        <button className="cx-round" title="Recusar solicitação de amizade" aria-label="Recusar solicitação de amizade" disabled={busy} onClick={() => void run(() => connections.dismiss(userId))}><Glyph name="close" size={20} /></button>
      </>}
      {relation.friend === 'friends' && <span className="cx-badge"><Glyph name="link2" size={16} />Amigos</span>}
      <MenuButton label={'Mais ações para ' + name} className="cx-round" items={[
        { label: 'Remover amizade', hidden: relation.friend !== 'friends', disabled: busy, danger: true, onSelect: () => {
          if (window.confirm('Remover ' + name + ' dos seus amigos?')) void run(() => connections.removeFriend(userId));
        } },
        relation.blocked
          ? { label: 'Desbloquear', disabled: busy, onSelect: () => void run(() => connections.unblock(userId)) }
          : { label: 'Bloquear', disabled: busy, danger: true, onSelect: () => {
            if (window.confirm('Bloquear ' + name + '? Vocês não poderão trocar mensagens, chamadas ou solicitações.')) void run(() => connections.block(userId));
          } },
        { label: 'Denunciar', disabled: busy, danger: true, onSelect: () => { connections.report({ id: userId, name }); onDone(); } },
      ]}><Glyph name="more" size={20} /></MenuButton>
    </div>
    {!relation.canMessage && !relation.blocked && <small className="field-help">Esta pessoa só recebe mensagens de amigos.</small>}
    {error && <p className="error-message" role="alert">{error}</p>}
  </div>;
}
