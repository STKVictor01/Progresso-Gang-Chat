import { createContext, useContext } from 'react';
import type { RealtimeEvent } from './realtime';

export type Status = 'online' | 'away' | 'busy' | 'offline';
export type OwnStatus = 'online' | 'away' | 'busy' | 'invisible';
export type Person = { id: string; name: string; description: string; avatarUrl: string | null; status: Status | null };
export type Conversation = { id: string; user: Person; lastMessage: { id: number; text: string; mine: boolean; timestamp: number; attachment: boolean } | null; unread: number; muted: boolean; canMessage: boolean; canCall: boolean };
export type CallInfo = { id: string; conversationId: string; video: boolean; state: 'ringing' | 'active'; direction: 'incoming' | 'outgoing'; peer: Person | null; createdAt: number; startedAt: number | null; serverNow: number };
export type Privacy = { friendRequests: 'everyone' | 'nobody'; messages: 'everyone' | 'friends'; calls: 'everyone' | 'friends' | 'nobody' };
export type ConnectionsData = {
  enabled: boolean;
  me: { status: OwnStatus; privacy: Privacy };
  friends: { user: Person; since: number }[];
  incoming: { user: Person; since: number }[];
  outgoing: { user: Person; since: number }[];
  blocked: Person[];
  conversations: Conversation[];
  call: CallInfo | null;
};
export type Relation = { friend: 'none' | 'friends' | 'outgoing' | 'incoming'; blocked: boolean; canRequest: boolean; canMessage: boolean; status: Status | null };

export type ConnectionsValue = {
  data: ConnectionsData | null;
  error: string;
  live: boolean;
  unread: number;
  refresh: () => Promise<void>;
  subscribe: (listener: (event: RealtimeEvent) => void) => () => void;
  active: Conversation | null;
  openConversation: (userId: string) => Promise<void>;
  openExisting: (conversation: Conversation) => void;
  closeConversation: () => void;
  request: (target: { username?: string; userId?: string }) => Promise<string>;
  accept: (userId: string) => Promise<void>;
  dismiss: (userId: string) => Promise<void>;
  removeFriend: (userId: string) => Promise<void>;
  block: (userId: string) => Promise<void>;
  unblock: (userId: string) => Promise<void>;
  report: (person: { id: string; name: string }, messageId?: number) => void;
  updateSettings: (settings: Partial<Privacy> & { status?: OwnStatus }) => Promise<void>;
  mute: (conversationId: string, muted: boolean) => Promise<void>;
};
export const ConnectionsContext = createContext<ConnectionsValue | null>(null);
export function useConnections() {
  const value = useContext(ConnectionsContext);
  if (!value) throw Error('Conexões não carregadas');
  return value;
}

export const STATUS_LABEL: Record<Status | 'invisible', string> = { online: 'Disponível', away: 'Ausente', busy: 'Ocupado', offline: 'Offline', invisible: 'Invisível' };
