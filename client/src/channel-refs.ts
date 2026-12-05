export type ChannelTarget = { id: string; kind: 'text' | 'voice' };
export type NamedChannel = ChannelTarget & { name: string };

const marker = '#canal=';
const targetPattern = /^(text|voice):([a-z0-9_-]{1,64})$/i;
const channelMarkup = /\[([^\]\n]+)\]\(#canal=(text|voice):([a-z0-9_-]{1,64})\)/gi;
const fold = (value: string) => value.normalize('NFC').toLocaleLowerCase('pt-BR');

export function channelHref({ kind, id }: ChannelTarget) { return marker + kind + ':' + id; }

export function channelTarget(hash: string): ChannelTarget | null {
  if (!hash.startsWith(marker)) return null;
  const match = targetPattern.exec(hash.slice(marker.length));
  return match ? { kind: match[1].toLowerCase() as ChannelTarget['kind'], id: match[2] } : null;
}

export function channelRefs(text: string) {
  return Array.from(text.matchAll(channelMarkup), match => ({
    start: match.index, end: match.index + match[0].length, label: match[1],
    target: { kind: match[2].toLowerCase() as ChannelTarget['kind'], id: match[3] },
  }));
}

export function channelLabel(text: string) { return text.replace(channelMarkup, '$1'); }

export function channelInsertion(channel: NamedChannel, channels: NamedChannel[]) {
  const label = '#' + channel.name;
  return channels.filter(item => fold(item.name) === fold(channel.name)).length > 1
    ? encodeChannel(channel)
    : label;
}

function encodeChannel(channel: NamedChannel) {
  const label = ('#' + channel.name).replace(/[\]\r\n]/g, ' ');
  return '[' + label + '](' + channelHref(channel) + ')';
}

// Work only on ordinary text. Existing hyperlinks and channel references keep their destinations.
export function storeChannelMentions(text: string, channels: NamedChannel[], links: { start: number; end: number }[]) {
  const byName = new Map<string, NamedChannel[]>();
  for (const channel of channels) {
    const name = fold(channel.name);
    byName.set(name, [...(byName.get(name) || []), channel]);
  }
  if (!byName.size) return text;
  const names = [...byName.keys()].sort((a,b) => b.length - a.length).map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp('(^|[\\s(])#(' + names.join('|') + ')(?=$|[\\s.,!?;:)])', 'giu');
  const replace = (chunk: string) => chunk.replace(pattern, (raw, before: string, name: string) => {
    const match = byName.get(fold(name));
    return match?.length === 1 ? before + encodeChannel(match[0]) : raw;
  });
  let start = 0, result = '';
  const refs = channelRefs(text);
  const spans = [...refs, ...links.filter(link => !refs.some(ref => link.start < ref.end && link.end > ref.start))];
  for (const span of spans.sort((a,b) => a.start - b.start)) {
    if (span.start < start) continue;
    result += replace(text.slice(start,span.start)) + text.slice(span.start,span.end);
    start = span.end;
  }
  return result + replace(text.slice(start));
}
