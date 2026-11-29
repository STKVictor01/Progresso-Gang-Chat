import { createContext, useContext } from 'react';
import type { CallInfo } from './connections-context';

export type CallPhase = 'idle' | 'outgoing' | 'connecting' | 'active' | 'reconnecting' | 'interrupted';
export type PrivateCallValue = {
  call: CallInfo | null;
  phase: CallPhase;
  start: (conversationId: string, video: boolean) => Promise<void>;
  startWithUser: (userId: string, video: boolean) => Promise<void>;
  hangup: () => Promise<void>;
  busy: boolean;
};
export const PrivateCallContext = createContext<PrivateCallValue | null>(null);
export function usePrivateCall() {
  const value = useContext(PrivateCallContext);
  if (!value) throw Error('Chamadas privadas não carregadas');
  return value;
}
