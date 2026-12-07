import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, escapeHtml } from '../public/markdown.js';

test('HTML 一律转义，不会执行消息里的标签', () => {
  assert.equal(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  const html = renderMarkdown('<script>alert(1)</script>');
  assert.ok(!html.includes('<script>'), html);
  assert.ok(html.includes('&lt;script&gt;'));
});

test('标题、粗体、斜体、删除线、行内代码', () => {
  const html = renderMarkdown('# 标题\n\n**粗** 与 *斜* 与 ~~删~~ 与 `code`');
  assert.ok(html.includes('<h3>标题</h3>'), html);
  assert.ok(html.includes('<strong>粗</strong>'));
  assert.ok(html.includes('<em>斜</em>'));
  assert.ok(html.includes('<del>删</del>'));
  assert.ok(html.includes('<code>code</code>'));
});

test('围栏代码块保留缩进与语言', () => {
  const html = renderMarkdown('```js\nconst a = 1;\n  if (a) {}\n```');
  assert.ok(html.includes('<pre class="code"><code data-lang="js">'), html);
  assert.ok(html.includes('  if (a) {}'), '缩进要原样保留');
  assert.ok(!html.includes('<br>'));
});

test('列表、引用、分隔线、表格', () => {
  const html = renderMarkdown('- 一\n- 二\n\n1. 甲\n2. 乙\n\n> 引用\n\n---\n\n| a | b |\n| --- | --- |\n| 1 | 2 |');
  assert.ok(html.includes('<ul><li>一</li><li>二</li></ul>'), html);
  assert.ok(html.includes('<ol><li>甲</li><li>乙</li></ol>'));
  assert.ok(html.includes('<blockquote>引用</blockquote>'));
  assert.ok(html.includes('<hr>'));
  assert.ok(html.includes('<th>a</th>') && html.includes('<td>1</td>'));
});

test('链接只认 http/https/mailto，并且自动链接裸地址', () => {
  const ok = renderMarkdown('[文档](https://example.com/x)');
  assert.ok(ok.includes('href="https://example.com/x"') && ok.includes('target="_blank"'), ok);
  const bare = renderMarkdown('见 https://example.com/a?b=1 这里');
  assert.ok(bare.includes('<a href="https://example.com/a?b=1"'), bare);
  const evil = renderMarkdown('[点我](javascript:alert(1))');
  assert.ok(!evil.includes('javascript:'), evil);
  assert.ok(evil.includes('点我'));
});

test('代码块里的星号与链接不被当成语法', () => {
  const html = renderMarkdown('```\n**不该加粗** [不该成链接](https://x.test)\n```');
  assert.ok(!html.includes('<strong>'), html);
  assert.ok(!html.includes('<a '), html);
});

test('each fence gets its own controls and a clean code payload', () => {
  const source = ['~~~~c# preview','  <tag> & "内容"  ','\t下一行','','~~~','~~~~','','~~~','second','~~~'].join('\r\n');
  const html = renderMarkdown(source, new Set([1]));
  assert.equal((html.match(/data-code-action="copy"/g)||[]).length,2);
  assert.equal((html.match(/type="button" data-code-action="wrap"/g)||[]).length,2);
  assert.ok(html.includes('<span class="code-language">c#</span>'));
  assert.ok(html.includes('<code data-lang="c#">  &lt;tag&gt; &amp; &quot;内容&quot;  \n\t下一行\n\n~~~</code>'));
  assert.ok(html.includes('data-code-index="1" data-wrapped'));
  assert.ok(!html.includes('data-code-index="0" data-wrapped'));
});

test('streamed fences and ordinary hash-prefixed text can be rendered before completion', () => {
  const html=renderMarkdown('#include\n\n~~~js example\n\tconst value = 1;');
  assert.ok(html.includes('<p>#include</p>'));
  assert.ok(html.includes('<code data-lang="js">\tconst value = 1;</code>'));
  assert.ok(renderMarkdown('~~~').includes('title="复制代码" disabled'));
});

test('会话截图只在正文引用处显示一张图片卡', () => {
  const source = '图前\n\n![结果图](<图集 1/结果(示例).jpg>)\n\n图后';
  const html = renderMarkdown(source, undefined, {imageCards:true});
  assert.equal(html.match(/class="local-image"/g)?.length, 1);
  assert.equal(html.match(/结果图/g)?.length, 1);
  assert.ok(html.includes('data-image-path="图集 1/结果(示例).jpg"'));
  assert.ok(html.indexOf('图前') < html.indexOf('class="local-image"'));
  assert.ok(html.indexOf('图后') > html.indexOf('</button>'));
  assert.ok(!html.includes('!'));
  const restricted = renderMarkdown(source);
  assert.ok(restricted.includes('结果图'));
  assert.ok(!restricted.includes('data-image-path'));
});

test('代码示例与外部图片不触发工作区图片读取', () => {
  const source = ['`![示例](demo.png)`', '', '~~~md', '![围栏](demo.png)', '~~~', '', '![网址](https://example.com/demo.png)'].join('\n');
  const html = renderMarkdown(source, undefined, {imageCards:true});
  assert.ok(html.includes('<code>![示例](demo.png)</code>'));
  assert.ok(html.includes('![围栏](demo.png)</code>'));
  assert.ok(html.includes('href="https://example.com/demo.png"'));
  assert.ok(!html.includes('data-image-path'));
  assert.ok(!html.includes('<img'));
});
