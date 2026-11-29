// Canal de eventos do servidor (SSE). Reconecta sozinho; quem usa também mantém uma verificação periódica de segurança.
export type RealtimeEvent = { type: string; data: Record<string, unknown> };
type Listener = (event: RealtimeEvent) => void;

const TYPES = ['ready', 'connections', 'presence', 'friend-request', 'dm', 'dm-update', 'read', 'peer-read', 'typing', 'call', 'call-ended'];

export function connectRealtime(onEvent: Listener, onStatus: (connected: boolean) => void) {
  let source: EventSource | null = null;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  function open() {
    if (stopped || typeof EventSource === 'undefined') return;
    source = new EventSource('/api/events');
    for (const type of TYPES) source.addEventListener(type, message => {
      let data: Record<string, unknown> = {};
      try { data = JSON.parse((message as MessageEvent).data || '{}'); } catch { /* Evento malformado é ignorado. */ }
      if (type === 'ready') { failures = 0; onStatus(true); }
      onEvent({ type, data });
    });
    source.onerror = () => {
      onStatus(false);
      // O navegador tenta de novo sozinho; após falhas seguidas (ex.: sessão expirada), espera mais antes de reabrir.
      if (source?.readyState === EventSource.CLOSED) {
        source = null; failures++;
        retry = setTimeout(open, Math.min(30000, 2000 * 2 ** Math.min(failures, 4)));
      }
    };
  }
  const online = () => { if (!source) { clearTimeout(retry); open(); } };
  window.addEventListener('online', online);
  open();
  return () => { stopped = true; clearTimeout(retry); source?.close(); window.removeEventListener('online', online); };
}
