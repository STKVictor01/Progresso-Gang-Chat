import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { MediaDeviceMenu, RoomAudioRenderer, RoomContext, StartAudio, TrackToggle, VideoTrack, isTrackReference, useConnectionState, useIsSpeaking, useLocalParticipant, useParticipants, useTracks } from '@livekit/components-react';
import type { TrackReference } from '@livekit/components-react';
import { ConnectionState, DisconnectReason, Room, RoomEvent, Track, VideoPreset } from 'livekit-client';
import { sharePlan } from './screen-share-quality';
import type { ShareQuality } from './screen-share-quality';
import type { Participant } from 'livekit-client';
import { jsonApi } from './api';
import { useAccount } from './accounts';
import { usePresence } from './presence';
import { microphoneOptions } from './call-settings';
import { useConnections } from './connections-context';
import type { CallInfo, Person } from './connections-context';
import { PrivateCallContext } from './private-call-context';
import type { CallPhase } from './private-call-context';
import { startRinging, systemNotify } from './notify';
import { PersonAvatar } from './person-avatar';
import { Glyph } from './glyphs';

export type VoiceBridge = { active: boolean; name: string; leave: () => Promise<void> };
export type CallControl = { active: boolean; end: () => Promise<void> };
type Mode = 'window' | 'mini' | 'full';
type Confirm = { title: string; text: string; accept: string; resolve: (ok: boolean) => void };
const REASONS: Record<string, string> = { ended: 'Chamada encerrada', declined: 'Chamada recusada', missed: 'Chamada não atendida', canceled: 'Chamada cancelada' };
// Mesma configuração das lives dos canais (screen-share-quality): sem ela, o padrão do LiveKit é 15 qps.
const QUALITY = {
  fluid: { label: 'Fluidez · 1080p, 60 qps (jogos e vídeos)', choice: { resolution: '1080', framerate: 60, bitrate: 'equilibrada', priority: 'fluidez' } as ShareQuality, hint: 'motion' as const, frameRate: 60, height: 1080 },
  high: { label: 'Equilíbrio · 1080p, 30 qps', choice: { resolution: '1080', framerate: 30, bitrate: 'equilibrada', priority: 'equilibrio' } as ShareQuality, hint: 'motion' as const, frameRate: 30, height: 1080 },
  detail: { label: 'Texto nítido · 1440p, 30 qps', choice: { resolution: '1440', framerate: 30, bitrate: 'equilibrada', priority: 'nitidez' } as ShareQuality, hint: 'detail' as const, frameRate: 30, height: 1440 },
  economy: { label: 'Econômica · 720p, 30 qps', choice: { resolution: '720', framerate: 30, bitrate: 'economica', priority: 'fluidez' } as ShareQuality, hint: 'motion' as const, frameRate: 30, height: 720 },
};
const browser = () => ({ safari: /^((?!chrome|chromium|crios|fxios|edg|android).)*safari/i.test(navigator.userAgent), firefox: /\bFirefox\//.test(navigator.userAgent) });
type Quality = keyof typeof QUALITY;
const canShareScreen = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices && 'getDisplayMedia' in navigator.mediaDevices;
const canChooseOutput = () => typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
const clock = (ms: number) => { const total = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60; return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0'); };
const errorText = (cause: unknown, fallback: string) => cause instanceof Error && cause.name === 'Error' ? cause.message : fallback;

export function PrivateCallProvider({ children, voice, controlRef }: { children: ReactNode; voice: VoiceBridge; controlRef: { current: CallControl | null } }) {
  const connections = useConnections();
  const [room] = useState(() => new Room({ adaptiveStream: true, dynacast: true, audioCaptureDefaults: microphoneOptions() }));
  const state = useConnectionState(room);
  const call = connections.data?.call ?? null;
  const [joining, setJoining] = useState(false);
  const [joinedId, setJoinedId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const callRef = useRef<CallInfo | null>(call);
  const voiceRef = useRef(voice);
  const retries = useRef(0);
  const { refresh, subscribe } = connections;
  useEffect(() => { callRef.current = call; voiceRef.current = voice; });

  const ask = (title: string, text: string, accept: string) => new Promise<boolean>(resolve => setConfirm({ title, text, accept, resolve }));
  // Uma pessoa usa o microfone em um lugar só: sair do canal de voz exige confirmação.
  async function releaseVoice() {
    if (!voiceRef.current.active) return true;
    if (!(await ask('Trocar para a chamada privada?', 'Você está no canal de voz ' + voiceRef.current.name + '. Para continuar, você sairá dele e entrará na chamada privada.', 'Sair do canal e continuar'))) return false;
    await voiceRef.current.leave();
    return true;
  }
  const enableMedia = useCallback(async (video: boolean) => {
    try { await room.localParticipant.setMicrophoneEnabled(true, microphoneOptions()); }
    catch { setError('Você entrou na chamada, mas o microfone não foi autorizado. Libere o acesso no navegador e ligue o microfone.'); }
    if (video) try { await room.localParticipant.setCameraEnabled(true); } catch { setError('A câmera não foi autorizada. Você pode ligá-la depois nos controles.'); }
  }, [room]);
  const connect = useCallback(async (callId: string, access: { token: string; serverUrl: string }) => {
    if (room.state !== ConnectionState.Disconnected) await room.disconnect();
    await room.connect(access.serverUrl, access.token);
    setJoinedId(callId); retries.current = 0;
  }, [room]);
  const rejoin = useCallback(async (automatic = false) => {
    const current = callRef.current; if (!current) return;
    setJoining(true); if (!automatic) setError('');
    try {
      const wasMic = room.localParticipant.isMicrophoneEnabled || !automatic;
      await connect(current.id, await jsonApi('/api/dm/calls/' + current.id + '/token', 'POST'));
      if (wasMic) await enableMedia(false);
    } catch (cause) { if (!automatic) setError(errorText(cause, 'Não foi possível reconectar. Confira a internet e tente novamente.')); throw cause; }
    finally { setJoining(false); }
  }, [room, connect, enableMedia]);

  const start = useCallback(async (conversationId: string, video: boolean) => {
    if (callRef.current) throw Error('Você já está em uma chamada privada.');
    if (!(await releaseVoice())) return;
    setJoining(true); setError(''); setNotice('');
    let created: string | null = null;
    try {
      const result = await jsonApi('/api/dm/calls', 'POST', { conversationId, video });
      created = result.call.id;
      void refresh();
      await connect(result.call.id, result);
      await enableMedia(video);
    } catch (cause) {
      await room.disconnect();
      // Se a mídia não conectou, a outra pessoa não deve continuar recebendo o toque.
      if (created) { await jsonApi('/api/dm/calls/' + created + '/end', 'POST').catch(() => {}); void refresh(); }
      throw Error(errorText(cause, 'Não foi possível iniciar a chamada. Confira a conexão.'), { cause }); }
    finally { setJoining(false); }
  // releaseVoice usa apenas referências atualizadas.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh, connect, enableMedia, room]);
  const startWithUser = useCallback(async (userId: string, video: boolean) => {
    const { conversation } = await jsonApi('/api/dm/conversations', 'POST', { userId });
    await start(conversation.id, video);
  }, [start]);
  async function accept(video: boolean) {
    const current = callRef.current; if (!current) return;
    if (!(await releaseVoice())) return;
    setJoining(true); setError('');
    try { const result = await jsonApi('/api/dm/calls/' + current.id + '/accept', 'POST'); void refresh(); await connect(current.id, result); await enableMedia(video); }
    catch (cause) { await room.disconnect(); setError(errorText(cause, 'Não foi possível atender. Tente novamente.')); }
    finally { setJoining(false); }
  }
  async function decline() { const current = callRef.current; if (current) await jsonApi('/api/dm/calls/' + current.id + '/decline', 'POST').catch(() => {}); void refresh(); }
  const hangup = useCallback(async () => {
    const current = callRef.current;
    await room.disconnect();
    if (current) await jsonApi('/api/dm/calls/' + current.id + '/end', 'POST').catch(() => {});
    setJoinedId(null); void refresh();
  }, [room, refresh]);

  // Sinais do servidor: chamada encerrada, recusada ou perdida.
  useEffect(() => subscribe(event => {
    if (event.type !== 'call-ended') return;
    const reason = String(event.data.reason || 'ended'), duration = Number(event.data.duration) || 0;
    void room.disconnect(); setJoinedId(null);
    setNotice((REASONS[reason] || 'Chamada encerrada') + (duration ? ' · ' + clock(duration) : ''));
    setTimeout(() => setNotice(''), 6000);
  }), [subscribe, room]);
  useEffect(() => { if (!call && room.state !== ConnectionState.Disconnected) void room.disconnect(); }, [call, room]);
  // Instabilidade: o LiveKit tenta sozinho; se a conexão cair de vez, buscamos novo acesso algumas vezes.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lost = (reason?: DisconnectReason) => {
      if (reason === DisconnectReason.CLIENT_INITIATED || callRef.current?.state !== 'active' || retries.current >= 4) return;
      retries.current++;
      timer = setTimeout(() => void rejoin(true).catch(() => {}), 1500 * retries.current);
    };
    room.on(RoomEvent.Disconnected, lost);
    return () => { room.off(RoomEvent.Disconnected, lost); clearTimeout(timer); };
  }, [room, rejoin]);
  useEffect(() => () => { void room.disconnect(); }, [room]);
  useEffect(() => { controlRef.current = { active: Boolean(call), end: hangup }; });

  const incoming = call && call.state === 'ringing' && call.direction === 'incoming' ? call : null;
  useEffect(() => {
    if (!incoming) return;
    void systemNotify((incoming.peer?.name || 'Alguém') + ' está ligando', incoming.video ? 'Chamada de vídeo' : 'Chamada de voz', 'call-' + incoming.id);
    return startRinging();
  }, [incoming]);

  const connectedToThis = Boolean(call && joinedId === call.id && state !== ConnectionState.Disconnected);
  let phase: CallPhase = 'idle';
  if (call && !incoming) {
    if (call.state === 'ringing') phase = 'outgoing';
    else if (joining) phase = 'connecting';
    else if (connectedToThis) phase = state === ConnectionState.Connected ? 'active' : state === ConnectionState.Connecting ? 'connecting' : 'reconnecting';
    else phase = 'interrupted';
  }
  const value = useMemo(() => ({ call, phase, start, startWithUser, hangup, busy: Boolean(call) || joining }), [call, phase, start, startWithUser, hangup, joining]);

  return <PrivateCallContext.Provider value={value}>
    {children}
    <RoomContext.Provider value={room}>
      {call && !incoming && <FloatingCall call={call} phase={phase} error={error} onDismissError={() => setError('')} onHangup={() => void hangup()} onRejoin={() => void rejoin().catch(() => {})} />}
      {connectedToThis && <RoomAudioRendererWithVolume />}
      {connectedToThis && <div className="pc-start-audio"><StartAudio label="Ativar o áudio da chamada privada" /></div>}
    </RoomContext.Provider>
    {incoming && <IncomingCall call={incoming} busy={joining} onAccept={video => void accept(video)} onDecline={() => void decline()} />}
    {notice && <div className="pc-notice" role="status"><Glyph name="hangup" size={18} />{notice}</div>}
    {!call && error && <div className="pc-notice error" role="alert">{error}<button className="icon-button" onClick={() => setError('')} aria-label="Fechar aviso"><Glyph name="close" size={16} /></button></div>}
    {confirm && <div className="pc-backdrop"><div className="pc-confirm" role="alertdialog" aria-modal="true" aria-labelledby="pc-confirm-title" aria-describedby="pc-confirm-text">
      <h2 id="pc-confirm-title">{confirm.title}</h2><p id="pc-confirm-text">{confirm.text}</p>
      <div><button className="button subtle" autoFocus onClick={() => { confirm.resolve(false); setConfirm(null); }}>Cancelar</button><button className="button primary" onClick={() => { confirm.resolve(true); setConfirm(null); }}>{confirm.accept}</button></div>
    </div></div>}
  </PrivateCallContext.Provider>;
}

// O volume é compartilhado entre o renderizador de áudio e o controle da janela flutuante.
const volumeListeners = new Set<(value: number) => void>();
let sharedVolume = (() => { try { const saved = Number(localStorage.getItem('pg-private-call-volume')); return saved > 0 && saved <= 1 ? saved : 1; } catch { return 1; } })();
function useSharedVolume() {
  const [volume, setVolume] = useState(sharedVolume);
  useEffect(() => { volumeListeners.add(setVolume); return () => { volumeListeners.delete(setVolume); }; }, []);
  const update = (value: number) => { sharedVolume = value; try { localStorage.setItem('pg-private-call-volume', String(value)); } catch { /* Preferência opcional. */ } volumeListeners.forEach(listener => listener(value)); };
  return [volume, update] as const;
}
function RoomAudioRendererWithVolume() { const [volume] = useSharedVolume(); return <RoomAudioRenderer volume={volume} />; }

function IncomingCall({ call, busy, onAccept, onDecline }: { call: CallInfo; busy: boolean; onAccept: (video: boolean) => void; onDecline: () => void }) {
  const peer = call.peer ?? { id: '', name: 'Alguém', avatarUrl: null, description: '', status: null };
  return <div className="pc-backdrop"><div className="pc-incoming" role="alertdialog" aria-modal="true" aria-labelledby="pc-incoming-title">
    <div className="pc-incoming-avatar"><PersonAvatar person={peer} size="lg" showStatus={false} /><span className="pc-pulse" aria-hidden="true" /></div>
    <span className="eyebrow">{call.video ? 'CHAMADA DE VÍDEO' : 'CHAMADA DE VOZ'} · PRIVADA</span>
    <h2 id="pc-incoming-title">{peer.name} está ligando</h2>
    <p>O microfone e a câmera só são ativados depois que você atender e o navegador pedir permissão.</p>
    <div className="pc-incoming-actions">
      <button className="pc-big decline" onClick={onDecline} disabled={busy}><Glyph name="hangup" size={22} /><span>Recusar</span></button>
      <button className="pc-big accept" onClick={() => onAccept(false)} disabled={busy} autoFocus><Glyph name="phone" size={22} /><span>{busy ? 'Conectando…' : 'Atender'}</span></button>
      {call.video && <button className="pc-big accept" onClick={() => onAccept(true)} disabled={busy}><Glyph name="video" size={22} /><span>Com vídeo</span></button>}
    </div>
  </div></div>;
}

function CallAvatar({ participant, person, label }: { participant?: Participant; person: { name: string; avatarUrl: string | null }; label: string }) {
  return participant ? <SpeakingAvatar participant={participant} person={person} label={label} /> : <span className="pc-person"><PersonAvatar person={person} size="lg" showStatus={false} /><small>{label}</small></span>;
}
function SpeakingAvatar({ participant, person, label }: { participant: Participant; person: { name: string; avatarUrl: string | null }; label: string }) {
  const speaking = useIsSpeaking(participant);
  return <span className={'pc-person ' + (speaking ? 'speaking' : '')}><PersonAvatar person={person} size="lg" showStatus={false} /><small>{label}{speaking ? ' · falando' : !participant.isMicrophoneEnabled ? ' · mudo' : ''}</small></span>;
}

function FloatingCall({ call, phase, error, onDismissError, onHangup, onRejoin }: { call: CallInfo; phase: CallPhase; error: string; onDismissError: () => void; onHangup: () => void; onRejoin: () => void }) {
  const { user } = useAccount();
  const { profiles } = usePresence();
  const participants = useParticipants();
  const { isMicrophoneEnabled, isCameraEnabled, isScreenShareEnabled, localParticipant } = useLocalParticipant();
  const tracks = useTracks([{ source: Track.Source.Camera, withPlaceholder: false }, { source: Track.Source.ScreenShare, withPlaceholder: false }]);
  const shareAudio = useTracks([Track.Source.ScreenShareAudio], { onlySubscribed: false });
  const [mode, setMode] = useState<Mode>('window');
  const [sharing, setSharing] = useState(false);
  const [quality, setQuality] = useState<Quality>('fluid');
  const [deviceError, setDeviceError] = useState('');
  const [volume, setVolume] = useSharedVolume();
  const [elapsed, setElapsed] = useState(0);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const peer: Person = call.peer ?? { id: '', name: 'Contato', avatarUrl: null, description: '', status: null };
  const me = { name: user.name, avatarUrl: profiles.find(person => person.id === user.id)?.avatarUrl ?? null };
  const remote = participants.find(participant => !participant.isLocal);
  const visible = tracks.filter(isTrackReference).filter(reference => !reference.publication.isMuted);
  const screen = visible.find(reference => reference.source === Track.Source.ScreenShare && !reference.participant.isLocal) ?? visible.find(reference => reference.source === Track.Source.ScreenShare);
  const remoteCamera = visible.find(reference => reference.source === Track.Source.Camera && !reference.participant.isLocal);
  const localCamera = visible.find(reference => reference.source === Track.Source.Camera && reference.participant.isLocal);
  const featured: TrackReference | undefined = screen ?? remoteCamera;
  const screenHasAudio = screen && shareAudio.some(reference => reference.participant.identity === screen.participant.identity);

  useEffect(() => {
    if (!call.startedAt) return;
    const skew = Date.now() - call.serverNow, startedAt = call.startedAt;
    const tick = () => setElapsed(Date.now() - skew - startedAt);
    const first = setTimeout(tick, 0), timer = setInterval(tick, 1000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [call.startedAt, call.serverNow]);
  useEffect(() => {
    // Mantém a janela dentro da tela ao girar o celular ou redimensionar.
    const reset = () => setOffset({ x: 0, y: 0 });
    window.addEventListener('resize', reset); return () => window.removeEventListener('resize', reset);
  }, []);

  const label = phase === 'outgoing' ? 'Chamando ' + peer.name + '…' : phase === 'connecting' ? 'Conectando…' : phase === 'reconnecting' ? 'Reconectando…' : phase === 'interrupted' ? 'Conexão interrompida' : clock(elapsed);
  const deviceFailure = () => setDeviceError('Confira as permissões de câmera, microfone ou tela do navegador e tente novamente.');
  async function stopShare() { try { await localParticipant.setScreenShareEnabled(false); } catch { deviceFailure(); } }
  async function changeQuality(next: Quality) {
    setQuality(next);
    const track = localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track?.mediaStreamTrack;
    if (track) try { await track.applyConstraints({ frameRate: QUALITY[next].frameRate, height: { max: QUALITY[next].height } }); track.contentHint = QUALITY[next].hint; } catch { /* Alguns navegadores não aplicam durante a transmissão. */ }
  }
  async function fullscreen() {
    const element = stage.current;
    if (document.fullscreenElement) { await document.exitFullscreen().catch(() => {}); return; }
    if (element?.requestFullscreen) { try { await element.requestFullscreen(); return; } catch { /* Usa o modo expandido. */ } }
    const video = element?.querySelector('video') as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (video?.webkitEnterFullscreen) { video.webkitEnterFullscreen(); return; }
    setMode('full');
  }
  function beginDrag(event: ReactPointerEvent<HTMLElement>) {
    if (mode !== 'window' || (event.target as HTMLElement).closest('button')) return;
    drag.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function moveDrag(event: ReactPointerEvent<HTMLElement>) {
    if (!drag.current) return;
    const maxX = window.innerWidth - 120, maxY = window.innerHeight - 120;
    setOffset({ x: Math.max(-maxX, Math.min(0, drag.current.ox + event.clientX - drag.current.x)), y: Math.max(-maxY, Math.min(0, drag.current.oy + event.clientY - drag.current.y)) });
  }

  const controls = <div className="pc-controls" role="group" aria-label="Controles da chamada privada">
    <div className="pc-control-pair"><TrackToggle source={Track.Source.Microphone} showIcon={false} className="pc-ctl" onDeviceError={deviceFailure} aria-label={isMicrophoneEnabled ? 'Desligar microfone' : 'Ligar microfone'} title={isMicrophoneEnabled ? 'Desligar microfone' : 'Ligar microfone'} disabled={phase === 'interrupted'}><Glyph name={isMicrophoneEnabled ? 'mic' : 'micOff'} /></TrackToggle>{mode !== 'mini' && <MediaDeviceMenu kind="audioinput" className="pc-menu" aria-label="Escolher microfone" title="Escolher microfone"><Glyph name="chevron" size={14} /></MediaDeviceMenu>}</div>
    <div className="pc-control-pair"><TrackToggle source={Track.Source.Camera} showIcon={false} className="pc-ctl" onDeviceError={deviceFailure} aria-label={isCameraEnabled ? 'Desligar câmera' : 'Ligar câmera'} title={isCameraEnabled ? 'Desligar câmera' : 'Ligar câmera'} disabled={phase === 'interrupted'}><Glyph name={isCameraEnabled ? 'camera' : 'cameraOff'} /></TrackToggle>{mode !== 'mini' && <MediaDeviceMenu kind="videoinput" className="pc-menu" aria-label="Escolher câmera" title="Escolher câmera"><Glyph name="chevron" size={14} /></MediaDeviceMenu>}</div>
    {isScreenShareEnabled
      ? <button className="pc-ctl on" onClick={() => void stopShare()} aria-label="Parar compartilhamento de tela" title="Parar compartilhamento"><Glyph name="screenOff" /></button>
      : <button className="pc-ctl" onClick={() => setSharing(true)} disabled={!canShareScreen() || phase === 'interrupted' || phase === 'outgoing'} aria-label="Compartilhar tela" title={canShareScreen() ? 'Compartilhar tela' : 'Este navegador não permite compartilhar a tela (comum em celulares)'}><Glyph name="screen" /></button>}
    {mode !== 'mini' && <label className="pc-volume" title="Volume da chamada"><Glyph name="volume" size={18} /><span className="sr-only">Volume da chamada</span><input type="range" min={0} max={1} step={0.05} value={volume} onChange={event => setVolume(Number(event.target.value))} /></label>}
    {mode !== 'mini' && canChooseOutput() && <MediaDeviceMenu kind="audiooutput" className="pc-menu pc-output" aria-label="Escolher saída de áudio" title="Escolher alto-falante ou fone"><Glyph name="headphones" size={18} /></MediaDeviceMenu>}
    <button className="pc-ctl hangup" onClick={onHangup} aria-label="Encerrar chamada" title="Encerrar chamada"><Glyph name="hangup" /></button>
  </div>;

  const windowActions = <div className="pc-window-actions">
    {mode !== 'mini' && <button className="icon-button" onClick={() => setMode('mini')} aria-label="Minimizar chamada" title="Minimizar"><Glyph name="minimize" size={18} /></button>}
    {mode !== 'window' && <button className="icon-button" onClick={() => setMode('window')} aria-label="Janela flutuante" title="Janela flutuante"><Glyph name="maximize" size={18} /></button>}
    {mode !== 'full' && <button className="icon-button" onClick={() => setMode('full')} aria-label="Maximizar chamada" title="Maximizar"><Glyph name="expand" size={18} /></button>}
  </div>;

  return <section className={'pc-float pc-' + mode} style={mode === 'window' ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined} aria-label={'Chamada privada com ' + peer.name}>
    <header className="pc-head" onPointerDown={beginDrag} onPointerMove={moveDrag} onPointerUp={() => { drag.current = null; }}>
      <span className="pc-head-avatars" aria-hidden="true"><PersonAvatar person={peer} size="sm" showStatus={false} /></span>
      <span className="pc-head-text"><strong>{peer.name}</strong><small role="status">{call.video ? 'Vídeo' : 'Voz'} · {label}</small></span>
      {windowActions}
    </header>
    {mode === 'mini' ? controls : <>
      <div className={'pc-stage ' + (featured ? 'has-media' : '')} ref={stage}>
        {featured ? <div className="pc-featured">
          <VideoTrack trackRef={featured} />
          <div className="pc-featured-bar"><span className={featured.source === Track.Source.ScreenShare ? 'live-label' : 'camera-label'}>{featured.source === Track.Source.ScreenShare ? 'TELA' : 'CÂMERA'}</span><span>{featured.participant.isLocal ? 'Você' : peer.name}{featured.source === Track.Source.ScreenShare ? (screenHasAudio ? ' · com áudio' : ' · sem áudio') : ''}</span><button className="icon-button" onClick={() => void fullscreen()} aria-label="Ver em tela cheia" title="Tela cheia"><Glyph name="expand" size={18} /></button></div>
        </div> : <div className="pc-people">
          <CallAvatar participant={remote} person={peer} label={remote ? peer.name : phase === 'outgoing' ? 'Aguardando resposta' : 'Aguardando ' + peer.name} />
          <CallAvatar participant={participants.find(participant => participant.isLocal)} person={me} label="Você" />
        </div>}
        {(localCamera || (featured && remoteCamera && featured !== remoteCamera)) && <div className="pc-pip">{featured && remoteCamera && featured !== remoteCamera && <VideoTrack trackRef={remoteCamera} />}{localCamera && <VideoTrack trackRef={localCamera} className="pc-self" />}</div>}
      </div>
      {isScreenShareEnabled && <div className="pc-share-bar" role="status"><span><i className="pc-rec" aria-hidden="true" />Você está compartilhando a tela</span><label>Qualidade<select value={quality} onChange={event => void changeQuality(event.target.value as Quality)}>{Object.entries(QUALITY).map(([value, item]) => <option key={value} value={value}>{item.label}</option>)}</select></label></div>}
      {phase === 'interrupted' && <div className="pc-interrupted" role="alert"><p>A conexão com a chamada caiu.</p><button className="button primary" onClick={onRejoin}>Reconectar</button></div>}
      {(error || deviceError) && <p className="pc-error" role="alert">{error || deviceError}<button className="icon-button" aria-label="Fechar aviso" onClick={() => { onDismissError(); setDeviceError(''); }}><Glyph name="close" size={14} /></button></p>}
      {controls}
    </>}
    {/* Fora da janela flutuante: ela usa transform para ser arrastada, o que prenderia a janela de compartilhar a ela. */}
    {sharing && createPortal(<ShareDialog quality={quality} onQuality={setQuality} onClose={() => setSharing(false)} onError={deviceFailure} />, document.body)}
  </section>;
}

function ShareDialog({ quality, onQuality, onClose, onError }: { quality: Quality; onQuality: (quality: Quality) => void; onClose: () => void; onError: () => void }) {
  const { localParticipant } = useLocalParticipant();
  const [surface, setSurface] = useState<'monitor' | 'window' | 'browser'>('monitor');
  const [audio, setAudio] = useState(true);
  const [busy, setBusy] = useState(false);
  const firefox = /\bFirefox\//.test(navigator.userAgent);
  async function share() {
    setBusy(true);
    const option = QUALITY[quality];
    try {
      // A captura só começa após esta confirmação e a escolha no seletor do próprio navegador.
      const plan = sharePlan(option.choice, browser());
      await localParticipant.setScreenShareEnabled(true, { audio, systemAudio: audio ? 'include' : 'exclude', suppressLocalAudioPlayback: true, video: { displaySurface: surface }, ...plan.capture, selfBrowserSurface: 'exclude', surfaceSwitching: 'include' }, { screenShareEncoding: plan.encoding, screenShareSimulcastLayers: plan.layers.map(layer => new VideoPreset(layer.width, layer.height, layer.maxBitrate, layer.maxFramerate)), degradationPreference: plan.degradationPreference, videoCodec: plan.videoCodec });
      onClose();
    } catch (cause) { if (!(cause instanceof DOMException && cause.name === 'NotAllowedError')) onError(); onClose(); }
    finally { setBusy(false); }
  }
  return <div className="pc-backdrop"><div className="pc-confirm pc-share" role="dialog" aria-modal="true" aria-labelledby="pc-share-title">
    <h2 id="pc-share-title">Compartilhar tela</h2>
    <p>Escolha o que mostrar. O navegador pedirá sua autorização antes de começar, e você pode parar a qualquer momento.</p>
    <fieldset className="cx-options pc-surfaces"><legend>O que compartilhar</legend>
      {([['monitor', 'Tela inteira'], ['window', 'Uma janela'], ['browser', 'Uma aba do navegador']] as const).map(([value, text]) => <label key={value}><input type="radio" name="surface" checked={surface === value} onChange={() => setSurface(value)} />{text}</label>)}
    </fieldset>
    <label>Qualidade<select value={quality} onChange={event => onQuality(event.target.value as Quality)}>{Object.entries(QUALITY).map(([value, item]) => <option key={value} value={value}>{item.label}</option>)}</select></label>
    <label className="cx-check"><input type="checkbox" checked={audio} onChange={event => setAudio(event.target.checked)} />Compartilhar o áudio, quando disponível</label>
    <small className="field-help">{firefox ? 'O Firefox não captura o áudio da tela. Para transmitir som, use Chrome ou Edge.' : 'No Chrome e no Edge, o áudio funciona melhor ao compartilhar uma aba. Em janelas e telas depende do sistema.'}</small>
    <div><button className="button subtle" onClick={onClose} disabled={busy}>Cancelar</button><button className="button primary" onClick={() => void share()} disabled={busy}>{busy ? 'Aguardando o navegador…' : 'Escolher e compartilhar'}</button></div>
  </div></div>;
}
