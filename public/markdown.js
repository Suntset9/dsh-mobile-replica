// 极简 Markdown 渲染器。
//
// 只为手机聊天窗口服务，不追求完整 CommonMark：
// 标题、粗斜体、删除线、行内代码、围栏代码块、列表、引用、分隔线、表格、链接与自动链接。
// 所有输入先整体转义再拼接标签，所以消息里的 HTML 一定不会被当标签执行；
// 链接只认 http/https/mailto，其余（javascript:、data:）降级成纯文本。

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch => ESCAPES[ch]);
}

function safeUrl(raw) {
  const url = String(raw).trim().replace(/^<|>$/g, '');
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return null;
  return url;
}

// Match inline code and image references together so examples stay literal.
const codeOrImage = /`([^`]+)`|!\[((?:\\.|[^\]\\\n])*)\]\(\s*(?:&lt;((?:(?!&gt;)[^\n])+)&gt;|((?:\\[() ]|\\(?![() ])|\([^()\s]*\)|[^()\s\\])+))\s*\)/g;

/** 行内元素。传入的必须是已转义文本。 */
function inline(text, imageCards) {
  const tokens = [];
  const save = markup => '\u0000' + (tokens.push(markup) - 1) + '\u0000';
  let html = text.replace(/\u0000/g, '\ufffd').replace(codeOrImage,
    (_, code, caption, enclosed, simple) => {
      if (code !== undefined) return save('<code>' + code + '</code>');
      const path = (enclosed || simple).replace(/\\([() ])/g, '$1');
      const label = caption.replace(/\\([\[\]\\])/g, '$1') || path.split(/[\\/]/).at(-1) || '图片';
      if (/^https?:\/\//i.test(path))
        return save('<a href="' + path + '" target="_blank" rel="noopener noreferrer">' + label + '</a>');
      const local = !/^(?:[a-z][a-z\d+.-]*:|[\\/]{2})/i.test(path) || /^[a-z]:[\\/]/i.test(path);
      if (!imageCards || !local || !/\.(png|jpe?g|gif|webp)$/i.test(path)) return save(label);
      return save('<button type="button" class="local-image" data-image-path="' + path + '">' +
        '<span class="image-caption"><span class="image-label">' + label + '</span>' +
        '<span class="image-state">查看图片</span></span></button>');
    });
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (whole, label, href) => {
    const url = safeUrl(href);
    return url ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
  });
  // 裸链接（避免吃到已生成的 a 标签里的 href）
  html = html.replace(/(^|[\s(])((?:https?:\/\/)[^\s<)]+)/g, (whole, lead, url) => `${lead}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  html = html.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  html = html.replace(/\u0000(\d+)\u0000/g, (_, index) => tokens[Number(index)]);
  return html.replace(/\n/g, '<br>');
}

function tableAlign(cell) {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return '';
}

function isDivider(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function splitRow(line) {
  const trimmed = line.trim().replace(/^\||\|$/g, '');
  return trimmed.split('|').map(cell => cell.trim());
}

const codeIcon = (path, className) => `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const copyIcon = codeIcon('M8 6V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2 M5 6h10a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z', 'code-copy-icon');
const doneIcon = codeIcon('m4 12 5 5L20 6', 'code-done-icon');
const wrapIcon = codeIcon('M3 5h17 M3 11h13a4 4 0 0 1 0 8h-5 M13 16l-3 3 3 3 M3 17h3', 'code-wrap-icon');

function codeBlock(body, language, index, wrapped) {
  // body is already HTML-escaped. The toolbar is outside <code> so copying textContent is lossless.
  const label = language ? ` data-lang="${language}"` : '';
  return `<div class="md-code-block" data-code-index="${index}"${wrapped ? ' data-wrapped' : ''}>
<div class="md-code-bar"><span class="code-language">${language || '代码'}</span>
<button type="button" data-code-action="wrap" aria-label="自动换行" title="自动换行" aria-pressed="${wrapped}">${wrapIcon}</button>
<button type="button" data-code-action="copy" aria-label="复制代码" title="复制代码"${body.length ? '' : ' disabled'}>${copyIcon}${doneIcon}</button></div>
<pre class="code"><code${label}>${body}</code></pre></div>`;
}

export function renderMarkdown(source, wrappedBlocks, {imageCards = false} = {}) {
  const format = value => inline(value, imageCards);
  const lines = escapeHtml(String(source ?? '').replace(/\r\n?/g, '\n')).split('\n');
  const out = [];
  let index = 0, codeIndex = 0;
  while (index < lines.length) {
    const line = lines[index];

    // 围栏代码块
    const fence = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && (fence[1][0] !== '`' || !fence[2].includes('`'))) {
      const marker = fence[1][0];
      const end = new RegExp(`^[ \\t]*${marker}{${fence[1].length},}[ \\t]*$`);
      const name = fence[2].trim().split(/\s+/, 1)[0];
      const lang = /^[\w.+#-]+$/.test(name) ? name : '';
      const body = [];
      index += 1;
      while (index < lines.length && !end.test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      index += 1;
      out.push(codeBlock(body.join('\n'), lang, codeIndex, wrappedBlocks?.has(codeIndex) || false));
      codeIndex++;
      continue;
    }

    // 表格：表头 + 分隔行
    if (line.includes('|') && index + 1 < lines.length && isDivider(lines[index + 1]) && lines[index + 1].includes('-')) {
      const head = splitRow(line);
      const align = splitRow(lines[index + 1]).map(tableAlign);
      index += 2;
      const rows = [];
      while (index < lines.length && lines[index].includes('|') && lines[index].trim() !== '') {
        rows.push(splitRow(lines[index]));
        index += 1;
      }
      const style = column => (align[column] ? ` style="text-align:${align[column]}"` : '');
      const headHtml = head.map((cell, column) => `<th${style(column)}>${format(cell)}</th>`).join('');
      const bodyHtml = rows.map(row => `<tr>${row.map((cell, column) => `<td${style(column)}>${format(cell)}</td>`).join('')}</tr>`).join('');
      out.push(`<table class="md-table"><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table>`);
      continue;
    }

    // 空行
    if (line.trim() === '') { index += 1; continue; }

    // 分隔线
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { out.push('<hr>'); index += 1; continue; }

    // 标题
    const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length + 2, 6);
      out.push(`<h${level}>${format(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }

    // 引用
    if (/^\s*&gt;\s?/.test(line)) {
      const body = [];
      while (index < lines.length && /^\s*&gt;\s?/.test(lines[index])) {
        body.push(lines[index].replace(/^\s*&gt;\s?/, ''));
        index += 1;
      }
      out.push(`<blockquote>${body.map(item => format(item)).join('<br>')}</blockquote>`);
      continue;
    }

    // 有序 / 无序列表（允许一层缩进的续行）
    const bullet = /^\s*([-*+])\s+(.*)$/.exec(line);
    const ordered = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      const tag = bullet ? 'ul' : 'ol';
      const items = [];
      const pattern = bullet ? /^\s*([-*+])\s+(.*)$/ : /^\s*(\d+)[.)]\s+(.*)$/;
      const start = ordered ? Number(ordered[1]) : 1;
      while (index < lines.length) {
        const match = pattern.exec(lines[index]);
        if (!match) break;
        items.push(`<li>${format(match[2])}</li>`);
        index += 1;
      }
      out.push(`<${tag}${tag === 'ol' && start !== 1 ? ` start="${start}"` : ''}>${items.join('')}</${tag}>`);
      continue;
    }

    // 普通段落：连续非空行合并
    const paragraph = [];
    while (index < lines.length && lines[index].trim() !== ''
      && !/^\s*#/.test(lines[index]) && !/^\s*(`{3,}|~{3,})/.test(lines[index])
      && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[index]) && !/^\s*&gt;/.test(lines[index])) {
      paragraph.push(lines[index]);
      index += 1;
    }
    if (!paragraph.length) paragraph.push(lines[index++]);
    out.push(`<p>${format(paragraph.join('\n'))}</p>`);
  }
  return out.join('');
}
