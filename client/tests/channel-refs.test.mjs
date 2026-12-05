import test from 'node:test';
import assert from 'node:assert/strict';
import { channelHref, channelInsertion, channelLabel, channelRefs, channelTarget, storeChannelMentions } from '../src/channel-refs.ts';
import { mentionQuery } from '../src/mentions.ts';
import { messageLinks } from '../src/message-links.ts';

const news = { id: 'news', kind: 'text', name: 'Avisos' };
const call = { id: 'geral', kind: 'voice', name: 'Reunião da Gang' };

test('sugere canais ao digitar # sem disputar com a menção de pessoas', () => {
  assert.deepEqual(mentionQuery('Veja #Reu', 9, '#'), { start: 5, end: 9, query: 'Reu' });
  assert.equal(mentionQuery('https://example.org/#Avisos', 27, '#'), null);
  assert.equal(mentionQuery('#Reu', 4), null);
});

test('salva pelo identificador e preserva fragmentos de links e texto semelhante', () => {
  const text = 'Veja #Avisos, (#Reunião da Gang)! https://example.org/#Avisos #Avisos2';
  const stored = storeChannelMentions(text, [news, call], messageLinks(text));
  assert.deepEqual(channelRefs(stored).map(ref => ref.target), [{ id: 'news', kind: 'text' }, { id: 'geral', kind: 'voice' }]);
  assert.equal(channelLabel(stored), text);
  assert.equal(storeChannelMentions(stored, [{ ...news, name: 'Comunicados' }, call], messageLinks(stored)), stored);
});

test('canais com o mesmo nome só viram links quando o destino for escolhido', () => {
  const same = { ...call, name: 'Avisos' };
  assert.equal(storeChannelMentions('#Avisos', [news, same], []), '#Avisos');
  assert.equal(channelRefs(channelInsertion(same, [news, same]))[0].target.kind, 'voice');
  assert.equal(channelRefs(channelInsertion(news, [news, same]))[0].target.kind, 'text');
});

test('a navegação aceita só destinos de canais bem formados', () => {
  for (const bad of ['#invite=geral', '#canal=other:geral', '#canal=text:../../foo', '#canal=voice:geral&setup=1']) {
    assert.equal(channelTarget(bad), null);
  }
  assert.deepEqual(channelTarget(channelHref(call)), { id: call.id, kind: call.kind });
});
