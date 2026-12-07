// Quote-reply helpers: a quoted passage travels to Claude as a Markdown blockquote at the top of the message.

export function quoteMd(text) {
  return text
    .trim()
    .split('\n')
    .map((l) => (l.trim() ? `> ${l}` : '>'))
    .join('\n');
}

// quote: a passage, a { text, note } from a quote card, or a list of them (several passages replied to
// at once). Each passage goes as a blockquote with its note right under it, then the reply.
export function withQuote(quote, reply) {
  const list = (Array.isArray(quote) ? quote : quote ? [quote] : []).map((q) => (typeof q === 'string' ? { text: q, note: '' } : q));
  return [...list.flatMap((q) => [quoteMd(q.text), q.note]), reply].filter((s) => s && s.trim()).join('\n\n');
}

// Whether any quote card carries a note (then the message can go with nothing else typed).
export const quotesHaveNote = (quotes) => !!quotes?.some((q) => q.note?.trim());

// Split a user message into its leading quoted passages and the rest, for the bubble:
// [[{ quote, note }, …] or null, rest]. A passage's note is the text up to the next passage; the text
// after the last passage is the rest.
export function splitQuote(text) {
  if (!/^>/.test(text || '')) return [null, text];
  const lines = text.split('\n');
  const pairs = [];
  let i = 0;
  while (i < lines.length && lines[i].startsWith('>')) {
    const q = [];
    while (i < lines.length && lines[i].startsWith('>')) q.push(lines[i++].replace(/^> ?/, ''));
    const after = [];
    while (i < lines.length && !(lines[i].startsWith('>') && after[after.length - 1] === '')) after.push(lines[i++]);
    pairs.push({ quote: q.join('\n').trim(), note: after.join('\n').trim() });
  }
  const rest = i < lines.length ? [pairs[pairs.length - 1].note, ...lines.slice(i)].join('\n') : pairs[pairs.length - 1].note;
  pairs[pairs.length - 1].note = '';
  return [pairs, rest];
}
