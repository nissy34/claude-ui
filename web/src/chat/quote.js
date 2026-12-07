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
// Marks where the text typed in the message box starts, after the passages, so a reply to the last
// passage and the message itself stay apart (Claude's own format has no such line).
const MSG = '<!-- message -->';
const MSG_RE = /^<!--\s*message\s*-->\s*$/;

// quote: a passage, a { text, note } from a quote card, or a list of them (several passages replied to
// at once). reply: what was typed in the message box, after them.
export function withQuote(quote, reply) {
  const list = (Array.isArray(quote) ? quote : quote ? [quote] : []).map((q) => (typeof q === 'string' ? { text: q, note: '' } : q));
  if (!list.length) return reply;
  const parts = list.map((q) => [`${MARK}\n${quoteMd(q.text)}`, q.note?.trim()].filter(Boolean).join('\n\n'));
  return [...parts, reply && reply.trim() ? `${MSG}\n${reply}` : ''].filter(Boolean).join('\n\n');
}

// Whether any quote card carries a note (then the message can go with nothing else typed).
export const quotesHaveNote = (quotes) => !!quotes?.some((q) => q.note?.trim());

// Split a user message into its quoted passages and the rest, for the bubble:
// [[{ quote, note }, …] or null, rest, split]. Each passage's reply is the text up to the next passage.
// After the last one, a "<!-- message -->" line splits its reply from the rest (split: true); without
// it, all of that text is the rest. Also reads a plain leading blockquote (older messages).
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
    while (i < lines.length && !MSG_RE.test(lines[i]) && !(marked ? MARK_RE.test(lines[i]) : lines[i].startsWith('>') && after[after.length - 1] === '')) after.push(lines[i++]);
    pairs.push({ quote: q.join('\n').trim(), note: after.join('\n').trim() });
    if (MSG_RE.test(lines[i] || '')) {
      const rest = lines.slice(i + 1).join('\n').trim();
      return [pairs, rest, !!pairs[pairs.length - 1].note && !!rest];
    }
  }
  const rest = [pairs[pairs.length - 1].note, ...lines.slice(i)].join('\n').trim();
  pairs[pairs.length - 1].note = '';
  return [pairs, rest, false];
}
