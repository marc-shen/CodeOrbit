import test from 'node:test';
import assert from 'node:assert/strict';
import { discordMarkdown } from '../src/bot/markdown.js';
import { formatRun, formatCompletion } from '../src/bot/format.js';
import type { Run } from '../src/core/types.js';

const run: Run = {id: 'run', sourceId: 'source', number: 1, userId: 'owner', projectId: 'project', cwd: '/project', kind: 'agent', state: 'running', holdsSlot: true, generation: 'generation', input: 'hello', output: '', createdAt: 1000, startedAt: 1000};

test('Markdown tables become readable records while links, inline code and escaped pipes survive', () => {
  const text = '## 存储\n\n| 位置 | 内容 |\n| --- | --- |\n| **数据库** | [查看](https://example.com) |\n| `a|b` | x\\|y |\n\n后续正文';
  const formatted = discordMarkdown(text);
  assert.match(formatted, /## 存储/); assert.match(formatted, /- \*\*数据库\*\*：[[]查看[\]]\(https:\/\/example.com\)/);
  assert.match(formatted, /`a\|b`/); assert.match(formatted, /x\\\|y/); assert.match(formatted, /后续正文$/); assert.doesNotMatch(formatted, /\| ---/);
  const wide = discordMarkdown('项目 | 状态 | 备注\n--- | :---: | ---:\n实现 | 完成 | **通过**');
  assert.match(wide, /- \*\*实现\*\*\n  状态：完成\n  备注：\*\*通过\*\*/);
});

test('table examples in code blocks stay literal and malformed tables are not consumed', () => {
  for (const fence of ['```md', '~~~~md']) {
    const close = fence.replace('md', '');
    const text = `${fence}\n| A | B |\n| --- | --- |\n| x | y |\n${close}`;
    assert.equal(discordMarkdown(text), text);
  }
  const malformed = 'A | B\n--- | --- | ---\nkeep this'; assert.equal(discordMarkdown(malformed), malformed);
  assert.equal(discordMarkdown('#### 标题\n- [x] 已做\n- [ ] 待做'), '### 标题\n- ✅ 已做\n- ⬜ 待做');
});

test('every output chunk shows status, empty runs are explicit and completion distinguishes outcomes', () => {
  const output = '## 回复\n\n' + '中文😀 **重点**\n'.repeat(400);
  const formatted = formatRun({...run, output}); assert(formatted.parts.length > 1);
  for (const part of formatted.parts) { assert(part.length <= 2000); assert(part.isWellFormed()); assert.match(part, /### ⏳ 正在运行/); }
  assert.match(formatRun(run).parts[0]!, /已开始处理/);
  assert.match(formatRun({...run, state: 'queued', holdsSlot: false}).parts[0]!, /已收到，等待执行/);
  for (const [state, label] of [['succeeded', '✅ 已完成'], ['failed', '❌ 执行失败'], ['cancelled', '⏹️ 已取消']] as const) {
    assert(formatCompletion({...run, state, holdsSlot: false, finishedAt: 62000}).includes(label + ' · 耗时 1 分 1 秒'));
  }
});

test('long agent output keeps original Markdown in its attachment; shell output stays literal', () => {
  const output = '| 位置 | 内容 |\n| --- | --- |\n' + '| 数据库 | **持久化** |\n'.repeat(1000);
  const formatted = formatRun({...run, output}); assert.equal(formatted.attachment!.toString(), output);
  assert(formatted.parts.some(p => p.includes('完整文本见附件'))); assert(formatted.parts.every(p => p.length <= 2000));
  const shell = formatRun({...run, kind: 'shell', output: '**literal**\n| a | b |\n| --- | --- |\n| c | d |'}).parts.join('\n');
  assert.match(shell, /```text\n\*\*literal\*\*/); assert.match(shell, /\| --- \| --- \|/);
});
