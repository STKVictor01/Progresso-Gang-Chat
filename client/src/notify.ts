// Avisos de mensagens e chamadas: som, vibração e notificação do sistema quando a aba não está visível.
let context: AudioContext | null = null;

export function unlockAudio() {
  try { context ??= new AudioContext(); void context.resume().catch(() => {}); } catch { /* O aviso visual continua disponível. */ }
}
function tone(frequencies: number[], step = 0.14, volume = 0.07) {
  if (!context || context.state !== 'running') return;
  const start = context.currentTime;
  frequencies.forEach((frequency, index) => {
    const oscillator = context!.createOscillator(), gain = context!.createGain();
    oscillator.type = 'sine'; oscillator.frequency.value = frequency;
    const at = start + index * step;
    gain.gain.setValueAtTime(volume, at); gain.gain.exponentialRampToValueAtTime(0.001, at + step);
    oscillator.connect(gain); gain.connect(context!.destination);
    oscillator.start(at); oscillator.stop(at + step);
    oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
  });
}
export const messageSound = () => tone([740, 988]);
export function startRinging() {
  const ring = () => { tone([659, 880, 659, 880], 0.18, 0.09); try { navigator.vibrate?.([300, 150, 300]); } catch { /* Vibração opcional. */ } };
  ring();
  const timer = setInterval(ring, 2200);
  return () => { clearInterval(timer); try { navigator.vibrate?.(0); } catch { /* Vibração opcional. */ } };
}

export const notificationsSupported = () => typeof Notification !== 'undefined';
export const notificationsGranted = () => notificationsSupported() && Notification.permission === 'granted';

let worker: Promise<ServiceWorkerRegistration | null> | null = null;
function registration() {
  // No Android, notificações de página exigem um service worker. Ele só trata cliques e não guarda páginas.
  worker ??= 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').catch(() => null) : Promise.resolve(null);
  return worker;
}
export async function requestNotifications() {
  if (!notificationsSupported()) return 'unsupported';
  const result = await Notification.requestPermission();
  if (result === 'granted') void registration();
  return result;
}
export async function systemNotify(title: string, body: string, tag: string, onClick?: () => void) {
  if (!notificationsGranted() || document.visibilityState === 'visible') return;
  try {
    const note = new Notification(title, { body, tag, icon: '/favicon.svg' });
    note.onclick = () => { window.focus(); onClick?.(); note.close(); };
  } catch {
    const ready = await registration();
    await ready?.showNotification(title, { body, tag, icon: '/favicon.svg' }).catch(() => {});
  }
}
