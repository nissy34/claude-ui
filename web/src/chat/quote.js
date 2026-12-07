// Quote-reply helpers: a quoted passage travels to Claude as a Markdown blockquote at the top of the message.

export function quoteMd(text) {
  return text
    .trim()
    .split('\n')
    .map((l) => (l.trim() ? `> ${l}` : '>'))
    .join('\n');
}

// Marks where each quoted passage starts, like Claude's own apps: "<!-- reply -->" then the passage as a
// blockquote, then the reply to it. Several passages follow one another the same way.
const MARK = '<!-- reply -->';
const MARK_RE = /^<!--\s*reply\b[^>]*-->\s*$/;

// quote: a passage, a { text, note } from a quote card, or a list of them (several passages replied to
// at once). reply: what was typed in the message box, after them.
export function withQuote(quote, reply) {
  const list = (Array.isArray(quote) ? quote : quote ? [quote] : []).map((q) => (typeof q === 'string' ? { text: q, note: '' } : q));
  if (!list.length) return reply;
  const parts = list.map((q) => [`${MARK}\n${quoteMd(q.text)}`, q.note?.trim()].filter(Boolean).join('\n\n'));
  return [...parts, reply].filter((s) => s && s.trim()).join('\n\n');
}

// Whether any quote card carries a note (then the message can go with nothing else typed).
export const quotesHaveNote = (quotes) => !!quotes?.some((q) => q.note?.trim());

// Split a user message into its quoted passages and the rest, for the bubble:
// [[{ quote, note }, …] or null, rest]. Each passage's reply is the text up to the next passage; the
// text after the last passage is the rest. Also reads a plain leading blockquote (older messages).
export function splitQuote(text) {
  const lines = (text || '').split('\n');
  const marked = MARK_RE.test(lines[0] || '');
  if (!marked && !/^>/.test(text || '')) return [null, text];
  const pairs = [];
  let i = 0;
  while (i < lines.length) {
    if (marked) {
      if (!MARK_RE.test(lines[i])) break;
      i++;
    } else if (!lines[i].startsWith('>')) break;
    const q = [];
    while (i < lines.length && lines[i].startsWith('>')) q.push(lines[i++].replace(/^> ?/, ''));
    const after = [];
    while (i < lines.length && !(marked ? MARK_RE.test(lines[i]) : lines[i].startsWith('>') && after[after.length - 1] === '')) after.push(lines[i++]);
    pairs.push({ quote: q.join('\n').trim(), note: after.join('\n').trim() });
  }
  const rest = [pairs[pairs.length - 1].note, ...lines.slice(i)].join('\n').trim();
  pairs[pairs.length - 1].note = '';
  return [pairs, rest];
}
