import { createContext, Fragment, useContext, useId, useMemo, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import { useAccount } from './accounts';
import { channelHref, channelInsertion, channelRefs, storeChannelMentions } from './channel-refs';
import type { ChannelTarget } from './channel-refs';
import { Glyph } from './glyphs';
import { mentionQuery } from './mentions';
import { messageLinks } from './message-links';

// eslint-disable-next-line react-refresh/only-export-components
export const OpenChannelContext = createContext<(target: ChannelTarget) => boolean>(() => false);

type Person = { id: string; name: string; avatarUrl?: string | null };

// eslint-disable-next-line react-refresh/only-export-components
export function useChatMentions(draft: string, setDraft: (draft: string) => void, input: RefObject<HTMLTextAreaElement | null>, people: Person[] = []) {
  const { text, voice } = useAccount();
  const channels = useMemo(() => [...text, ...voice], [text, voice]);
  const id = useId();
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [dismissedAt, setDismissedAt] = useState(-1);
  const channelQuery = mentionQuery(draft, caret, '#');
  const userQuery = mentionQuery(draft, caret);
  const query = channelQuery && (!userQuery || channelQuery.start > userQuery.start) ? channelQuery : userQuery;
  const pickingChannel = !!query && query === channelQuery;
  const matches = (name: string) => name.toLocaleLowerCase('pt-BR').includes(query?.query.trim().toLocaleLowerCase('pt-BR') ?? '');
  const options = !query || dismissedAt === caret ? [] : (pickingChannel
    ? channels.filter(channel => matches(channel.name)).slice(0,8).map(channel => ({
        id: channel.kind + ':' + channel.id, name: channel.name, detail: channel.kind === 'voice' ? 'Canal de voz' : 'Canal de texto',
        icon: <Glyph name={channel.kind === 'voice' ? 'headphones' : 'message'} size={16} />,
        content: channelInsertion(channel, channels),
      }))
    : people.filter(person => matches(person.name)).slice(0,8).map(person => ({
        id: person.id, name: person.name, detail: '',
        icon: person.avatarUrl ? <img className="member-avatar" src={person.avatarUrl} alt="" /> : <span className="member-avatar">{person.name.slice(0,2).toLocaleUpperCase('pt-BR')}</span>,
        content: '@' + person.name,
      })));
  const selected = Math.min(index, options.length - 1);

  function choose(position: number) {
    const element = input.current;
    if (!query || !element || !options[position]) return;
    const content = options[position].content + ' ';
    const value = draft.slice(0, query.start) + content + draft.slice(query.end);
    if (value.length > element.maxLength) return;
    const next = query.start + content.length;
    setDraft(value); setCaret(next); setDismissedAt(next); setIndex(0);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(next,next); });
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!options.length || event.nativeEvent.isComposing) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      setIndex((selected + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
    } else if (event.key === 'Escape') setDismissedAt(caret);
    else if (event.key === 'Enter' && !event.shiftKey) choose(selected);
    else return false;
    event.preventDefault();
    return true;
  }

  return {
    listId: options.length ? id : undefined,
    currentOption: options.length ? id + '-' + selected : undefined,
    onKeyDown,
    setCaret,
    resetAt(position: number) { setCaret(position); setDismissedAt(-1); setIndex(0); },
    serialize(value: string) { return storeChannelMentions(value, channels, messageLinks(value)); },
    list: !!options.length && <div className="mention-suggestions" id={id} role="listbox" aria-label={pickingChannel ? 'Canais para mencionar' : 'Pessoas para mencionar'}>
      {options.map((option, position) => <button key={option.id} type="button" role="option" id={id + '-' + position}
        aria-selected={position === selected} onPointerDown={event => event.preventDefault()} onClick={() => choose(position)}>
        {option.icon}<span>{option.name}</span>{option.detail && <small>{option.detail}</small>}
      </button>)}
    </div>,
  };
}

export function ChannelMentions({ value, mark }: { value: string; mark: (value: string) => ReactNode }) {
  const { text, voice } = useAccount();
  const openChannel = useContext(OpenChannelContext);
  const refs = channelRefs(value);
  return <>{refs.map((ref, index) => {
    const before = value.slice(refs[index - 1]?.end ?? 0, ref.start);
    const channel = (ref.target.kind === 'text' ? text : voice).find(item => item.id === ref.target.id);
    return <Fragment key={ref.start}>{mark(before)}{channel
      ? <a className="message-link channel-mention" href={channelHref(ref.target)}
          title={channel.kind === 'voice' ? 'Abrir canal de voz' : 'Abrir canal de texto'}
          onClick={event => {
            if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && openChannel(ref.target)) event.preventDefault();
          }}>{channel.kind === 'voice' && <Glyph name="headphones" size={14} />}#{channel.name}</a>
      : <span className="channel-mention-unavailable" title="Canal indisponível">{ref.label}</span>}</Fragment>;
  })}{mark(value.slice(refs.at(-1)?.end ?? 0))}</>;
}
