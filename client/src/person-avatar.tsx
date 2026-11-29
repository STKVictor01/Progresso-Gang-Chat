import { useState } from 'react';
import { STATUS_LABEL } from './connections-context';
import type { Status } from './connections-context';

export function PersonAvatar({ person, size = 'md', showStatus = true }: { person: { name: string; avatarUrl: string | null; status?: Status | null }; size?: 'sm' | 'md' | 'lg'; showStatus?: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  return <span className={'cx-avatar cx-avatar-' + size}>
    {person.avatarUrl && failed !== person.avatarUrl ? <img src={person.avatarUrl} alt="" onError={() => setFailed(person.avatarUrl)} /> : <span aria-hidden="true">{person.name.slice(0, 2).toLocaleUpperCase('pt-BR')}</span>}
    {showStatus && person.status && <i className={'cx-status cx-status-' + person.status} title={STATUS_LABEL[person.status]} />}
  </span>;
}
