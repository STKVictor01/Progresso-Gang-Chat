import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { MediaDeviceMenu, RoomAudioRenderer, RoomContext, TrackToggle, VideoTrack, useConnectionState, useIsSpeaking, useLocalParticipant, useParticipants, useTracks } from '@livekit/components-react';
import type { TrackReference } from '@livekit/components-react';
import { ConnectionState, Room, RoomEvent, Track, VideoPreset } from 'livekit-client';
import type { Participant } from 'livekit-client';
import { api } from './api';
import { usePresence } from './presence';
import { ProfileAvatar } from './profile-card';
import { AudioOutputControl } from './audio-output';
import { readShareQuality, sharePlan } from './screen-share-quality';
import { ScreenShareQualityControl } from './screen-share-settings';

// Chamadas privadas entre duas pessoas. A sinalização (tocar, atender, recusar, encerrar) passa pelo
// servidor; a mídia vai pelo LiveKit (WebRTC, com STUN/TURN do próprio LiveKit), numa sala só dos dois.
// Usa uma conexão separada da dos canais de voz, então nada do que já existe nas calls muda.
export type CallView = { id:string; state:'ringing'|'active'|'ended'|'declined'|'missed'|'canceled'; video:boolean; peerId:string; direction:'incoming'|'outgoing'; createdAt:number; acceptedAt:number|null; endedAt:number|null; endedBy:string|null };
type Mode = 'window' | 'mini' | 'full';
type PrivateCallState = {
  call:CallView | null; connected:boolean; busy:boolean;
  start:(peerId:string, video:boolean) => Promise<void>;
  hangUp:() => Promise<void>;
  inCall:boolean;
};
const PrivateCallContext = createContext<PrivateCallState | null>(null);
// eslint-disable-next-line react-refresh/only-export-components
export function usePrivateCall() { const value = useContext(PrivateCallContext); if (!value) throw Error('Chamadas privadas não carregadas'); return value; }

const ENDED:Record<string,string> = { declined:'Chamada recusada.', missed:'Chamada não atendida.', canceled:'Chamada cancelada.', ended:'Chamada encerrada.' };
const live = (call:CallView | null) => Boolean(call && (call.state === 'ringing' || call.state === 'active'));

// Toque de chamada gerado no navegador (sem arquivo de áudio).
function useRingtone(kind:'incoming'|'outgoing'|null) {
  useEffect(() => {
    if (!kind) return;
    let context:AudioContext | null = null;
    try { context = new AudioContext(); } catch { return; }
    const beep = () => {
      if (!context || context.state === 'closed') return;
      const now = context.currentTime, notes = kind === 'incoming' ? [660, 880] : [440];
      notes.forEach((frequency, index) => {
        const oscillator = context!.createOscillator(), gain = context!.createGain();
        oscillator.frequency.value = frequency; oscillator.type = 'sine';
        gain.gain.setValueAtTime(0, now + index * 0.22); gain.gain.linearRampToValueAtTime(kind === 'incoming' ? 0.12 : 0.05, now + index * 0.22 + 0.02); gain.gain.linearRampToValueAtTime(0, now + index * 0.22 + 0.2);
        oscillator.connect(gain).connect(context!.destination); oscillator.start(now + index * 0.22); oscillator.stop(now + index * 0.22 + 0.22);
      });
    };
    void context.resume().catch(() => {}); beep();
    const timer = window.setInterval(beep, kind === 'incoming' ? 1800 : 3000);
    return () => { window.clearInterval(timer); void context?.close().catch(() => {}); };
  }, [kind]);
}
function useDuration(since:number | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!since) return; const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, [since]);
  if (!since) return '';
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60, rest = seconds % 60;
  return (hours ? hours + ':' + String(minutes).padStart(2, '0') : String(minutes)) + ':' + String(rest).padStart(2, '0');
}

// Confirmações próprias (sair de um canal de voz para a chamada privada, por exemplo).
function ConfirmDialog({ message, confirmLabel, onAnswer }:{ message:string; confirmLabel:string; onAnswer:(ok:boolean) => void }) {
  return <dialog className="admin-dialog call-confirm" ref={element => { if (element && !element.open) element.showModal(); }} onCancel={event => { event.preventDefault(); onAnswer(false); }} aria-labelledby="call-confirm-title">
    <header><h2 id="call-confirm-title">Trocar de chamada?</h2></header>
    <p>{message}</p>
    <div className="call-confirm-actions"><button type="button" className="button subtle" onClick={() => onAnswer(false)}>Cancelar</button><button type="button" className="button primary" onClick={() => onAnswer(true)}>{confirmLabel}</button></div>
  </dialog>;
}

export function PrivateCallProvider({ children, voiceChannelName, leaveVoice, registerGuard }:{ children:ReactNode; voiceChannelName:string | null; leaveVoice:() => Promise<void>; registerGuard:(guard:{ active:boolean; end:() => Promise<void> }) => void }) {
  const [room] = useState(() => new Room({ adaptiveStream:true, dynacast:true }));
  const [call, setCall] = useState<CallView | null>(null);
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<Mode>('window');
  const [confirm, setConfirm] = useState<{ message:string; label:string; resolve:(ok:boolean) => void } | null>(null);
  const callRef = useRef<CallView | null>(null);
  const ask = (message:string, label:string) => new Promise<boolean>(resolve => setConfirm({ message, label, resolve }));
  const show = useCallback((text:string) => { setNotice(text); window.setTimeout(() => setNotice(current => current === text ? '' : current), 5000); }, []);
  const disconnect = useCallback(async () => { setConnected(false); await room.disconnect().catch(() => {}); }, [room]);
  // Antes de entrar numa chamada privada, pergunta se pode sair do canal de voz.
  const leaveVoiceIfNeeded = useCallback(async () => {
    if (!voiceChannelName) return true;
    const ok = await ask('Você está no canal de voz ' + voiceChannelName + '. Para entrar na chamada privada, você sairá desse canal.', 'Sair e continuar');
    if (ok) await leaveVoice();
    return ok;
  }, [voiceChannelName, leaveVoice]);
  const join = useCallback(async (data:{ token:string; serverUrl:string; call:CallView }, withVideo:boolean) => {
    await room.disconnect().catch(() => {});
    await room.connect(data.serverUrl, data.token);
    setConnected(true);
    // O navegador pede a permissão do microfone/câmera aqui; nada é capturado sem ela.
    try { await room.localParticipant.setMicrophoneEnabled(true); } catch { show('Você entrou na chamada, mas o microfone não foi liberado. Confira as permissões do navegador.'); }
    if (withVideo) { try { await room.localParticipant.setCameraEnabled(true); } catch { show('A câmera não foi liberada. Você pode ligá-la depois.'); } }
  }, [room, show]);
  async function request(path:string, body?:unknown) {
    const response = await api(path, { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body ?? {}) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(data.error || 'Não foi possível concluir. Tente novamente.');
    return data;
  }
  const start = useCallback(async (peerId:string, video:boolean) => {
    if (busy) return;
    if (live(callRef.current) && !(await ask('Você já está em uma chamada privada. Encerrar e ligar para outra pessoa?', 'Encerrar e ligar'))) return;
    if (!(await leaveVoiceIfNeeded())) return;
    setBusy(true);
    try {
      const data = await request('/api/calls', { userId:peerId, video });
      callRef.current = data.call; setCall(data.call); setMode('window');
      await join(data, video);
    } catch (cause) { show(cause instanceof Error ? cause.message : 'Não foi possível ligar.'); await disconnect(); }
    finally { setBusy(false); }
  }, [busy, join, leaveVoiceIfNeeded, show, disconnect]);
  async function accept(withVideo:boolean) {
    const current = callRef.current; if (!current || busy) return;
    if (!(await leaveVoiceIfNeeded())) return;
    setBusy(true);
    try { const data = await request('/api/calls/' + current.id + '/accept'); callRef.current = data.call; setCall(data.call); setMode('window'); await join(data, withVideo); }
    catch (cause) { show(cause instanceof Error ? cause.message : 'Não foi possível atender.'); }
    finally { setBusy(false); }
  }
  async function rejoin() {
    const current = callRef.current; if (!current || busy) return;
    if (!(await leaveVoiceIfNeeded())) return;
    setBusy(true);
    try { const data = await request('/api/calls/' + current.id + '/join'); await join(data, false); }
    catch (cause) { show(cause instanceof Error ? cause.message : 'Não foi possível voltar para a chamada.'); }
    finally { setBusy(false); }
  }
  const hangUp = useCallback(async () => {
    const current = callRef.current;
    await disconnect();
    if (current) { await request(current.state === 'ringing' && current.direction === 'incoming' ? '/api/calls/' + current.id + '/decline' : '/api/calls/' + current.id + '/end').catch(() => {}); }
    callRef.current = null; setCall(null);
  }, [disconnect]);
  // Situação da chamada: a cada 2,5 s com a aba visível e 8 s em segundo plano.
  useEffect(() => {
    let timer:number | undefined, active = true;
    async function poll() {
      try {
        const response = await api('/api/calls', { cache:'no-store' });
        if (response.ok) {
          const { calls } = await response.json() as { calls:CallView[] };
          const current = callRef.current;
          const mine = current ? calls.find(item => item.id === current.id) : undefined;
          const ringing = calls.filter(item => live(item)).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
          if (current && (!mine || !live(mine))) {
            // Terminou do outro lado (recusada, não atendida, encerrada).
            await disconnect(); callRef.current = null; setCall(null);
            show(ENDED[mine?.state ?? 'ended'] ?? 'Chamada encerrada.');
          } else if (mine) { callRef.current = mine; setCall(mine); }
          else if (ringing) { callRef.current = ringing; setCall(ringing); }
        }
      } catch { /* Tenta de novo na próxima. */ }
      if (active) timer = window.setTimeout(poll, document.hidden ? 8000 : 2500);
    }
    void poll();
    const back = () => { if (!document.hidden) { window.clearTimeout(timer); void poll(); } };
    document.addEventListener('visibilitychange', back);
    return () => { active = false; window.clearTimeout(timer); document.removeEventListener('visibilitychange', back); };
  }, [disconnect, show]);
  // Caiu de vez (sem internet por muito tempo): oferece voltar, a chamada continua no servidor.
  useEffect(() => {
    const dropped = () => setConnected(false);
    room.on(RoomEvent.Disconnected, dropped);
    return () => { room.off(RoomEvent.Disconnected, dropped); void room.disconnect(); };
  }, [room]);
  useEffect(() => { registerGuard({ active:live(call), end:hangUp }); }, [call, hangUp, registerGuard]);
  const incoming = call?.state === 'ringing' && call.direction === 'incoming';
  useRingtone(incoming ? 'incoming' : call?.state === 'ringing' && call.direction === 'outgoing' && connected ? 'outgoing' : null);
  const value = useMemo(() => ({ call, connected, busy, start, hangUp, inCall:live(call) }), [call, connected, busy, start, hangUp]);
  return <PrivateCallContext.Provider value={value}>
    {children}
    {incoming && call && <IncomingCall call={call} busy={busy} onAccept={withVideo => void accept(withVideo)} onDecline={() => void hangUp()}/>}
    {call && !incoming && <RoomContext.Provider value={room}><CallWindow call={call} connected={connected} mode={mode} setMode={setMode} onHangUp={() => void hangUp()} onRejoin={() => void rejoin()} busy={busy}/></RoomContext.Provider>}
    {notice && <div className="call-notice" role="status">{notice}<button type="button" className="icon-button" onClick={() => setNotice('')} aria-label="Fechar aviso">×</button></div>}
    {confirm && <ConfirmDialog message={confirm.message} confirmLabel={confirm.label} onAnswer={ok => { confirm.resolve(ok); setConfirm(null); }}/>}
  </PrivateCallContext.Provider>;
}

function usePeer(peerId:string) {
  const { profiles } = usePresence();
  const profile = profiles.find(person => person.id === peerId);
  return { name:profile?.name ?? 'Contato', avatarUrl:profile?.avatarUrl ?? null };
}

function IncomingCall({ call, busy, onAccept, onDecline }:{ call:CallView; busy:boolean; onAccept:(video:boolean) => void; onDecline:() => void }) {
  const peer = usePeer(call.peerId);
  const accept = useRef<HTMLButtonElement>(null);
  useEffect(() => { accept.current?.focus(); }, []);
  return <section className="incoming-call" role="alertdialog" aria-labelledby="incoming-call-title" aria-describedby="incoming-call-kind">
    <div className="incoming-call-avatar"><ProfileAvatar person={peer} className="member-avatar"/></div>
    <div className="incoming-call-copy"><strong id="incoming-call-title">{peer.name}</strong><span id="incoming-call-kind">{call.video ? 'Chamada de vídeo' : 'Chamada de voz'}…</span></div>
    <div className="incoming-call-actions">
      <button type="button" className="call-round decline" onClick={onDecline} disabled={busy} aria-label="Recusar chamada" title="Recusar"><CallIcon name="hangup"/></button>
      {call.video && <button type="button" className="call-round accept" onClick={() => onAccept(true)} disabled={busy} aria-label="Atender com vídeo" title="Atender com vídeo"><CallIcon name="camera"/></button>}
      <button ref={accept} type="button" className="call-round accept" onClick={() => onAccept(false)} disabled={busy} aria-label={call.video ? 'Atender só com áudio' : 'Atender'} title={call.video ? 'Atender só com áudio' : 'Atender'}><CallIcon name="phone"/></button>
    </div>
  </section>;
}

function CallIcon({ name }:{ name:'phone'|'hangup'|'camera'|'expand'|'shrink'|'mini'|'fullscreen' }) {
  const paths:Record<string,ReactNode> = {
    phone:<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z"/>,
    hangup:<path d="M3 15.5c5-4.7 13-4.7 18 0l-2.5 2.5-3.5-1.5V14a10 10 0 0 0-6 0v2.5L5.5 18 3 15.5Z"/>,
    camera:<><rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3"/></>,
    expand:<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>,
    shrink:<path d="M3 8h5V3M21 8h-5V3M3 16h5v5M21 16h-5v5"/>,
    mini:<path d="M5 12h14"/>,
    fullscreen:<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>,
  };
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function SpeakingAvatar({ participant, person }:{ participant?:Participant; person:{ name:string; avatarUrl:string | null } }) {
  return participant ? <SpeakingRing participant={participant} person={person}/> : <span className="call-avatar"><ProfileAvatar person={person} className="member-avatar"/></span>;
}
function SpeakingRing({ participant, person }:{ participant:Participant; person:{ name:string; avatarUrl:string | null } }) {
  const speaking = useIsSpeaking(participant);
  return <span className={'call-avatar' + (speaking ? ' speaking' : '')}><ProfileAvatar person={person} className="member-avatar"/>{speaking && <span className="sr-only">falando</span>}</span>;
}

// Abre o vídeo em tela cheia (no iPhone, o player nativo).
function fullscreen(element:HTMLElement | null) {
  if (!element) return;
  const video = element.querySelector('video') as (HTMLVideoElement & { webkitEnterFullscreen?:() => void }) | null;
  if (element.requestFullscreen) void element.requestFullscreen().catch(() => video?.webkitEnterFullscreen?.());
  else video?.webkitEnterFullscreen?.();
}
function Tile({ track, label }:{ track:TrackReference; label:string }) {
  const box = useRef<HTMLDivElement>(null);
  return <div className={'call-tile' + (track.source === Track.Source.ScreenShare ? ' is-screen' : '')} ref={box}>
    <VideoTrack trackRef={track}/>
    <span className="call-tile-label">{label}</span>
    <button type="button" className="call-tile-full" onClick={() => fullscreen(box.current)} aria-label={'Ver ' + label + ' em tela cheia'} title="Tela cheia"><CallIcon name="fullscreen"/></button>
  </div>;
}

function CallWindow({ call, connected, mode, setMode, onHangUp, onRejoin, busy }:{ call:CallView; connected:boolean; mode:Mode; setMode:(mode:Mode) => void; onHangUp:() => void; onRejoin:() => void; busy:boolean }) {
  const peer = usePeer(call.peerId);
  const state = useConnectionState();
  const participants = useParticipants();
  const { localParticipant, isMicrophoneEnabled } = useLocalParticipant();
  const remote = participants.find(participant => !participant.isLocal);
  const tracks = useTracks([Track.Source.Camera, Track.Source.ScreenShare], { onlySubscribed:false }).filter((item):item is TrackReference => Boolean(item.publication));
  const duration = useDuration(call.acceptedAt);
  const [volume, setVolume] = useState(1);
  const [shareQuality, setShareQuality] = useState(readShareQuality);
  const plan = useMemo(() => sharePlan(shareQuality, { safari:/^((?!chrome|chromium|crios|fxios|edg|android).)*safari/i.test(navigator.userAgent), firefox:/\bFirefox\//.test(navigator.userAgent) }), [shareQuality]);
  const canShare = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices && 'getDisplayMedia' in navigator.mediaDevices);
  const isScreenShareEnabled = tracks.some(item => item.participant.isLocal && item.source === Track.Source.ScreenShare);
  const status = !connected ? 'Desconectado' : state === ConnectionState.Reconnecting || state === ConnectionState.SignalReconnecting ? 'Reconectando…' : call.state === 'ringing' ? 'Chamando…' : duration;
  const remoteTracks = tracks.filter(item => !item.participant.isLocal), localTracks = tracks.filter(item => item.participant.isLocal);
  const deviceError = () => undefined;
  if (mode === 'mini') return <aside className="call-mini" aria-label={'Chamada com ' + peer.name}>
    <SpeakingAvatar participant={remote} person={peer}/>
    <button type="button" className="call-mini-body" onClick={() => setMode('window')} aria-label="Abrir a janela da chamada"><strong>{peer.name}</strong><small>{status}</small></button>
    {connected && <TrackToggle source={Track.Source.Microphone} className="call-control" aria-label={isMicrophoneEnabled ? 'Desligar microfone' : 'Ligar microfone'} title={isMicrophoneEnabled ? 'Desligar microfone' : 'Ligar microfone'}/>}
    <button type="button" className="call-control hangup" onClick={onHangUp} aria-label="Encerrar chamada" title="Encerrar chamada"><CallIcon name="hangup"/></button>
    <RoomAudioRenderer volume={volume}/>
  </aside>;
  return <section className={'call-window' + (mode === 'full' ? ' is-full' : '')} aria-label={'Chamada privada com ' + peer.name}>
    <header className="call-window-head">
      <div className="call-people">
        <SpeakingAvatar participant={remote} person={peer}/>
        <div><strong>{peer.name}</strong><small aria-live="polite">{status}</small></div>
      </div>
      <div className="call-window-tools">
        <button type="button" className="icon-button" onClick={() => setMode('mini')} aria-label="Minimizar chamada" title="Minimizar"><CallIcon name="mini"/></button>
        <button type="button" className="icon-button" onClick={() => setMode(mode === 'full' ? 'window' : 'full')} aria-label={mode === 'full' ? 'Diminuir janela' : 'Maximizar chamada'} title={mode === 'full' ? 'Diminuir' : 'Maximizar'}><CallIcon name={mode === 'full' ? 'shrink' : 'expand'}/></button>
      </div>
    </header>
    <div className="call-stage">
      {remoteTracks.length ? remoteTracks.map(item => <Tile key={item.publication.trackSid} track={item} label={item.source === Track.Source.ScreenShare ? 'Tela de ' + peer.name : peer.name}/>)
        : <div className="call-placeholder"><SpeakingAvatar participant={remote} person={peer}/><p>{call.state === 'ringing' ? 'Chamando ' + peer.name + '…' : remote ? (call.video ? 'Câmera desligada' : 'Chamada de voz') : connected ? 'Aguardando ' + peer.name + ' entrar…' : 'Você saiu da chamada neste aparelho.'}</p></div>}
      {localTracks.map(item => <div key={item.publication.trackSid} className={'call-self' + (item.source === Track.Source.ScreenShare ? ' is-screen' : '')}><VideoTrack trackRef={item}/><span>{item.source === Track.Source.ScreenShare ? 'Sua tela' : 'Você'}</span></div>)}
    </div>
    {!connected ? <div className="call-controls-row"><button type="button" className="button primary" onClick={onRejoin} disabled={busy}>{busy ? 'Entrando…' : 'Voltar para a chamada'}</button><button type="button" className="call-control hangup" onClick={onHangUp} aria-label="Encerrar chamada" title="Encerrar"><CallIcon name="hangup"/></button></div>
      : <div className="call-controls-row" role="toolbar" aria-label="Controles da chamada privada">
        <div className="media-control"><TrackToggle source={Track.Source.Microphone} onDeviceError={deviceError} className="call-control" aria-label={isMicrophoneEnabled ? 'Desligar microfone' : 'Ligar microfone'} title={isMicrophoneEnabled ? 'Desligar microfone' : 'Ligar microfone'}/><MediaDeviceMenu kind="audioinput" aria-label="Escolher microfone"/></div>
        <div className="media-control"><TrackToggle source={Track.Source.Camera} onDeviceError={deviceError} className="call-control" aria-label={localParticipant.isCameraEnabled ? 'Desligar câmera' : 'Ligar câmera'} title={localParticipant.isCameraEnabled ? 'Desligar câmera' : 'Ligar câmera'}/><MediaDeviceMenu kind="videoinput" aria-label="Escolher câmera"/></div>
        {canShare && <div className="media-control share-control"><TrackToggle source={Track.Source.ScreenShare} className="call-control" captureOptions={{ audio:true, systemAudio:'include', suppressLocalAudioPlayback:false, ...plan.capture }} publishOptions={{ screenShareEncoding:plan.encoding, screenShareSimulcastLayers:plan.layers.map(layer => new VideoPreset(layer.width, layer.height, layer.maxBitrate, layer.maxFramerate)), degradationPreference:plan.degradationPreference, videoCodec:plan.videoCodec }} aria-label={isScreenShareEnabled ? 'Parar de compartilhar a tela' : 'Compartilhar tela'} title={isScreenShareEnabled ? 'Parar de compartilhar' : 'Compartilhar tela'}/><ScreenShareQualityControl quality={shareQuality} onChange={setShareQuality} sharing={isScreenShareEnabled}/></div>}
        <AudioOutputControl icon={<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>} onUnsupported={() => undefined}/>
        <label className="call-volume" title={'Volume de ' + peer.name}><span className="sr-only">Volume de {peer.name}</span><input type="range" min="0" max="1" step="0.05" value={volume} onChange={event => setVolume(Number(event.target.value))}/></label>
        <button type="button" className="call-control hangup" onClick={onHangUp} aria-label="Encerrar chamada" title="Encerrar chamada"><CallIcon name="hangup"/></button>
      </div>}
    {connected && <RoomAudioRenderer volume={volume}/>}
  </section>;
}
