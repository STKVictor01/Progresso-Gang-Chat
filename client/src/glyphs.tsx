import type { ReactNode } from 'react';

export type GlyphName = 'link2' | 'message' | 'phone' | 'video' | 'check' | 'close' | 'block' | 'flag' | 'bell' | 'bellOff' | 'search' | 'plus' | 'back' | 'more' | 'mic' | 'micOff' | 'camera' | 'cameraOff' | 'screen' | 'screenOff' | 'hangup' | 'minimize' | 'maximize' | 'expand' | 'volume' | 'smile' | 'send' | 'shield' | 'user' | 'settings' | 'clip' | 'edit' | 'reply' | 'trash' | 'copy' | 'chevron' | 'headphones';
// Traço próprio das Conexões: linhas retas e cantos vivos, no mesmo espírito construtivista do site.
export function Glyph({ name, size = 20, label }: { name: GlyphName; size?: number; label?: string }) {
  const paths: Record<GlyphName, ReactNode> = {
    link2: <><circle cx="7" cy="12" r="4" /><circle cx="17" cy="12" r="4" /><path d="M11 12h2" /></>,
    message: <path d="M4 5h16v11H9l-5 4V5Z" />,
    phone: <path d="M6 3h4l2 5-3 2a11 11 0 0 0 5 5l2-3 5 2v4a2 2 0 0 1-2 2A17 17 0 0 1 4 5a2 2 0 0 1 2-2Z" />,
    video: <><rect x="3" y="6" width="12" height="12" rx="1" /><path d="m15 10 6-3v10l-6-3" /></>,
    check: <path d="m5 12 5 5 9-10" />,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    block: <><circle cx="12" cy="12" r="8" /><path d="m6.5 6.5 11 11" /></>,
    flag: <path d="M5 21V4h11l-2 4 2 4H5" />,
    bell: <path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4l2-2Zm4 4h4" />,
    bellOff: <><path d="M6 16V11a6 6 0 0 1 9-5.2M18 11v5l2 2H8m2 2h4" /><path d="m3 3 18 18" /></>,
    search: <><circle cx="11" cy="11" r="6" /><path d="m20 20-4.5-4.5" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    back: <path d="M15 5 8 12l7 7" />,
    more: <><circle cx="5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="19" cy="12" r="1.2" /></>,
    mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></>,
    micOff: <><path d="M15 10V6a3 3 0 0 0-5.8-1M9 9v2a3 3 0 0 0 5 2.2M5 11a7 7 0 0 0 11.5 5.4M19 11a7 7 0 0 1-.6 2.8M12 18v3" /><path d="m3 3 18 18" /></>,
    camera: <><rect x="3" y="6" width="12" height="12" rx="1" /><path d="m15 10 6-3v10l-6-3" /></>,
    cameraOff: <><path d="M10 6h5v5m0 4v3H3V6h2m10 4 6-3v10l-4-2" /><path d="m3 3 18 18" /></>,
    screen: <><rect x="3" y="4" width="18" height="12" rx="1" /><path d="M8 20h8M12 16v4M9 10l3-3 3 3M12 7v6" /></>,
    screenOff: <><rect x="3" y="4" width="18" height="12" rx="1" /><path d="M8 20h8M12 16v4M9 7l6 6M15 7l-6 6" /></>,
    hangup: <path d="M3 14c5-5 13-5 18 0l-2 3-4-1v-3a10 10 0 0 0-6 0v3l-4 1-2-3Z" />,
    minimize: <path d="M5 19h14" />,
    maximize: <rect x="4" y="4" width="16" height="16" rx="1" />,
    expand: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
    volume: <><path d="M11 5 6 9H3v6h3l5 4V5Z" /><path d="M15 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12" /></>,
    smile: <><circle cx="12" cy="12" r="8" /><path d="M9 10h.01M15 10h.01M8.5 14a4 4 0 0 0 7 0" /></>,
    send: <path d="m4 12 16-8-6 16-2-6-8-2Z" />,
    shield: <><path d="M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6l-8-3Z" /><path d="m9 12 2 2 4-4" /></>,
    user: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2" /></>,
    clip: <path d="m8 13 7-7a3 3 0 0 1 4 4L9 20a5 5 0 0 1-7-7L13 2" />,
    edit: <path d="M4 20h4L19 9l-4-4L4 16v4Z" />,
    reply: <path d="M10 8 4 13l6 5M4 13h10a6 6 0 0 1 6 6" />,
    trash: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />,
    chevron: <path d="m7 10 5 5 5-5" />,
    headphones: <><path d="M4 15v-3a8 8 0 0 1 16 0v3" /><rect x="3" y="14" width="4" height="6" rx="1" /><rect x="17" y="14" width="4" height="6" rx="1" /></>,
    copy: <><rect x="8" y="8" width="12" height="12" rx="1" /><path d="M16 8V4H4v12h4" /></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden={label ? undefined : true} role={label ? 'img' : undefined} aria-label={label}>{paths[name]}</svg>;
}
