import { HttpError } from '../store.js';
import { desktopFilePrompt } from '../../public/codex-message.js';

export const rich = row => row.input.some(i => i.type !== 'text' || i.text_elements?.length || i.textElements?.length);

// Desktop references use UTF-8 byte ranges. An unchanged placeholder should
// follow its text when a Chinese caption is edited before or after it.
function editedSpans(spans, before, after) {
  const old = Buffer.from(before), next = Buffer.from(after);
  let prefix = 0, suffix = 0;
  const shared = Math.min(old.length, next.length);
  while (prefix < shared && old[prefix] === next[prefix]) prefix++;
  while (suffix < shared - prefix && old[old.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
  return spans.flatMap(span => {
    const range = span.byteRange || span.byte_range;
    if (!range) return [];
    const {start, end} = range;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > old.length || start >= end) return [];
    if (end <= prefix) return [span];
    const token = old.subarray(start, end);
    const pos = start >= old.length - suffix ? start + next.length - old.length : next.indexOf(token);
    if (pos < 0 || (start < old.length - suffix && next.lastIndexOf(token) !== pos)) return [];
    return [{...span, [span.byteRange ? 'byteRange' : 'byte_range']:{start:pos, end:pos + token.length}}];
  });
}

export function editInput(row, content) {
  const previous = row.input.filter(p => p.type === 'text');
  if (!content.some(p => p.text.trim()) && !row.input.some(p => p.type !== 'text') &&
      !previous.some(p => desktopFilePrompt(p.text))) throw new HttpError(400,'请输入消息正文');
  if (!previous.length) return [...content.filter(p => p.text.length), ...row.input];
  if (content.length !== previous.length) {
    if (!rich(row) && !previous.some(p => desktopFilePrompt(p.text))) return content;
    throw new HttpError(409,'这条排队消息已改变，请查看最新队列');
  }
  let index = 0;
  return row.input.map(part => {
    if (part.type !== 'text') return part;
    const value = content[index++].text;
    const prompt = desktopFilePrompt(part.text);
    if ((prompt?.request ?? part.text) === value) return part;
    const text = (prompt?.prefix || '') + value;
    return withText(part,text);
  });
}

export function withText(part,text) {
  if (part.text === text) return part;
  const edited = {...part,text};
  for (const key of ['text_elements','textElements']) {
    if (part[key]?.length) edited[key] = editedSpans(part[key],part.text,text);
  }
  return edited;
}
