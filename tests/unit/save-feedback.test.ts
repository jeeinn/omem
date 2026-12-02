// 写入反馈的契约（2026-10-27）：一次写入必须能回答「写没写、锚没锚上、为什么被挡、下一步怎么走」。
// 这里锁的是文案里的可执行信息，不是措辞本身——但每条断言都对应一个曾经踩过的坑。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { OmemIndex } from '../../src/core/index.js';
import { handleTool } from '../../src/mcp/tools.js';
import { defaultConfig } from '../../src/core/config.js';
import type { ToolCtx } from '../../src/mcp/tools.js';
import { writeSessionFile } from '../../src/collect/session-store.js';
import { readEntryFile } from '../../src/core/store.js';
import { tailLog } from '../../src/core/log.js';
import { commitEntry } from '../../src/core/commit.js';
import { makeHome, cleanupHome } from './helpers.js';

const QUOTE = '服务注册失败时要回到开通流程重新走一遍';
let home: string;
let index: OmemIndex;
let ctx: ToolCtx;

function textOf(r: Awaited<ReturnType<typeof handleTool>>): string {
  return r.content.map((c) => c.text).join('\n');
}

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
  ctx = { home, config: defaultConfig(), index };
  writeSessionFile(
    home,
    {
      session_id: 'probe-0001',
      agent: 'claude-code',
      project_fp: 'local:abcd1234',
      started_ts: '2026-10-27T00:00:00.000Z',
      ended_ts: '2026-10-27T00:10:00.000Z',
      cwd: 'X:/x',
      messages: [
        {
          session_id: 'probe-0001', agent: 'claude-code', ts: '2026-10-27T00:00:00.000Z',
          project_fp: 'local:abcd1234', role: 'user', content: QUOTE,
        },
      ],
    },
    `## user\n${QUOTE}`,
    'hash-probe-0001',
  );
  index.catchUp();
});

afterEach(() => {
  index.close();
  cleanupHome(home);
});

describe('save_memory: 不吸收会话', () => {
  it('带 session_id 和 evidence 仍然写成 0.9，并且不落会话引用', async () => {
    const r = await handleTool('save_memory', {
      content: '注册失败要回开通流程', session_id: 'probe-0001', evidence: [QUOTE], topic: 'reg-flow',
    }, ctx);
    const text = textOf(r);
    expect(text).toContain('confidence 0.9');
    expect(text).toContain('does not absorb sessions');
    expect((r.structuredContent as any).confidence).toBe(0.9);
    const saved = readEntryFile(index.pathByTopic('reg-flow')!);
    expect(saved?.fm.session_id).toBeUndefined();
    expect(saved?.fm.evidence).toEqual([]);
  });

  it('逗号拼接的 session_id 被忽略，不拆进 source_sessions', async () => {
    const r = await handleTool('save_memory', {
      content: '多会话吸收', session_id: 'probe-0001, probe-0002', evidence: [QUOTE], topic: 'multi-absorb',
    }, ctx);
    expect(textOf(r)).toContain('does not absorb sessions');
    const saved = readEntryFile(index.pathByTopic('multi-absorb')!);
    expect(saved?.fm.session_id).toBeUndefined();
    expect(saved?.fm.source_sessions).toEqual([]);
  });
});

describe('save_memory: 拒绝与去重的文案要能执行', () => {
  it('同 topic 再写一次就覆盖，回执不说 supersedes，也不出现 -- 前缀', async () => {
    const first = await handleTool('save_memory', { content: '第一版正文 alpha', topic: 'conflict-topic' }, ctx);
    expect(first.isError).toBeFalsy();
    const r = await handleTool('save_memory', { content: '第二版正文 beta', topic: 'conflict-topic' }, ctx);
    const text = textOf(r);
    expect(text).toContain('Updated (topic: conflict-topic');
    expect((r.structuredContent as any).updated).toBe(true);
    expect(text).not.toContain('supersedes');
    expect(text).not.toContain('--force');
    expect(text).not.toContain('--supersedes');
  });

  it('缺少 topic 是工具级错误（不允许静默生成名字）', async () => {
    const r = await handleTool('save_memory', { content: '没有主题的正文 gamma' }, ctx);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('topic is required');
  });

  it('dedup 命中但 topic 不同时，说明元数据没写进去', async () => {
    const first = await handleTool('save_memory', { content: '完全相同的正文 epsilon', topic: 'epsilon-owner' }, ctx);
    expect(first.isError).toBeFalsy();
    const r = await handleTool('save_memory', { content: '完全相同的正文 epsilon', topic: 'wanted-topic' }, ctx);
    const text = textOf(r);
    expect(text).toContain('nothing was written again');
    expect(text).toContain('wanted-topic');
    expect(text).toContain('epsilon-owner');
    expect((r.structuredContent as any).status).toBe('deduped');
  });

  it('未知参数被点名，并对看起来对的错名字给出别名', async () => {
    const r = await handleTool('save_memory', {
      content: '带臆造参数的写入 zeta', topic: 'unknown-arg-topic', session_ids: ['x'], force: true,
    }, ctx);
    const text = textOf(r);
    expect(text).toContain('Ignored unknown argument(s)');
    expect(text).toContain('session_ids');
    expect(text).toContain('does not absorb sessions');
  });

  it('非法 type 提示回落，不静默存成 fact', async () => {
    const r = await handleTool('save_memory', { topic: 'auto-topic', content: '类型写错了 eta', type: 'note' }, ctx);
    expect(textOf(r)).toContain('stored as fact');
  });

  it('超长内容被拒绝而不是截断，回执给出超限量与两个出口', async () => {
    const long = '很长'.repeat(1500); // 3000 字符
    const r = await handleTool('save_memory', { topic: 'auto-topic', content: long }, ctx);
    const text = textOf(r);
    expect(text).toContain('Not written: content is 3,000 characters, over the 2,000 limit by 1,000.');
    expect(text).toContain('Options: (a) tighten the body');
    expect(text).not.toContain('Truncated');
    expect((r.structuredContent as any).status).toBe('excluded');
    expect((r.structuredContent as any).over_cap.overflow).toBe(1000);
  });
});

describe('save_memory: dry_run 的「不落盘」承诺', () => {
  it('dry_run 只预告，不动既有条目的置信度', async () => {
    const first = await handleTool('save_memory', { topic: 'auto-topic', content: '待预演的正文 theta' }, ctx);
    const topic = (first.structuredContent as any).topic as string;
    const before = index.getByTopic(topic)!.confidence;
    const r = await handleTool('save_memory', { topic: 'auto-topic', content: '预演的新正文 iota', dry_run: true }, ctx);
    const text = textOf(r);
    expect(text).toContain('[dry-run]');
    expect(index.getByTopic(topic)!.confidence).toBe(before);
    expect((r.structuredContent as any).dry_run).toBe(true);
    // 预演不该把正文写进库
    expect(index.rows().map((r) => ({ topic: r.row.topic }))).toHaveLength(1);
  });

  it('A-5：confirm_ids 已删除，MCP 侧没有盖章通道', async () => {
    const first = await handleTool('save_memory', { topic: 'auto-topic', content: '待确认的正文 kappa' }, ctx);
    const topic = (first.structuredContent as any).topic as string;
    const before = index.getByTopic(topic)!.confidence;
    // 未知参数会被点名并忽略，而不是偷偷生效
    const r = await handleTool('save_memory', { topic: 'auto-topic', content: '待确认的正文 kappa', confirm_ids: [topic] }, ctx);
    const text = textOf(r);
    expect(text).toContain('confirm_ids');
    expect(index.getByTopic(topic)!.confidence).toBe(before);
    expect((r.structuredContent as any).confirmed).toBeUndefined();
  });
});

describe('save_memory: 审计日志记的是显式写入', () => {
  it('commit 事件的 confidence 是 0.9，不带会话锚定', async () => {
    await handleTool('save_memory', {
      content: '审计归因的正文 lambda', session_id: 'probe-0001', evidence: [QUOTE], topic: 'audit-case',
    }, ctx);
    const ev = tailLog(home, 30)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e.event === 'commit' && e.status === 'written');
    expect(ev).toBeTruthy();
    expect(ev!.confidence).toBe(0.9);
    expect(ev!.session_found).toBeUndefined();
    expect(ev!.anchors).toBeUndefined();
  });
});

describe('save_memory: 去重漂移的口径与误伤', () => {
  it('请求的 tags 没写进既有条目时说出来', async () => {
    await handleTool('save_memory', { topic: 'auto-topic', content: '完全相同的正文 nu' }, ctx);
    const r = await handleTool('save_memory', { topic: 'auto-topic', content: '完全相同的正文 nu', tags: ['wanted-tag'] }, ctx);
    expect(textOf(r)).toContain('wanted-tag');
    expect((r.structuredContent as any).metadata_drift)
      .toEqual([expect.stringContaining('wanted-tag')]);
  });

  it('元数据一致时不虚报漂移', async () => {
    await handleTool('save_memory', { content: '一致的正文 xi', topic: 'same-topic', tags: ['t1'], type: 'decision' }, ctx);
    const r = await handleTool('save_memory', { content: '一致的正文 xi', topic: 'same-topic', tags: ['t1'], type: 'decision' }, ctx);
    expect((r.structuredContent as any).status).toBe('deduped');
    expect((r.structuredContent as any).metadata_drift).toEqual([]);
  });

  it('没给 type 时不因回落成 fact 而误报漂移', async () => {
    await handleTool('save_memory', { topic: 'auto-topic', content: '经验类型的正文 omicron', type: 'experience' }, ctx);
    const r = await handleTool('save_memory', { topic: 'auto-topic', content: '经验类型的正文 omicron' }, ctx);
    expect((r.structuredContent as any).metadata_drift).toEqual([]);
  });

  it('dry_run 预演命中去重时也报出会丢哪些元数据', async () => {
    await handleTool('save_memory', { topic: 'auto-topic', content: '预演去重的正文 pi' }, ctx);
    const r = await handleTool('save_memory', { content: '预演去重的正文 pi', topic: 'preview-topic', dry_run: true }, ctx);
    expect(textOf(r)).toContain('Metadata that would be lost to content dedup');
    expect(textOf(r)).toContain('preview-topic');
  });
});

// 端到端护栏（0355873）：回执里说的必须和磁盘上的一致。
// save_memory 新语义下不收 evidence、固定 0.9，不再触发 rescore；rescore 的四个边界
// 由 tests/unit/dedup-rescore.test.ts 直调 commitEntry pin 住。这里保留 MCP 回执这一层
// 的「说写没写、报几分」契约——它只能经 handleTool 走到，直调 core 函数测不到。
describe('save_memory: 回执与落盘一致（端到端）', () => {
  it('首次写入：回执的 topic / status / confidence 与落盘正文一致', async () => {
    const r = await handleTool('save_memory', {
      content: '端到端回执正文 alpha', topic: 'receipt-first',
    }, ctx);
    const sc = r.structuredContent as any;
    expect(textOf(r)).toContain('Saved (topic: receipt-first');
    expect(textOf(r)).toContain('confidence 0.9');
    expect(sc.status).toBe('written');
    expect(sc.confidence).toBe(0.9);
    expect(sc.path).toBeTruthy();
    const saved = readEntryFile(index.pathByTopic('receipt-first')!);
    expect(saved?.fm.confidence).toBe(0.9);
    expect(saved?.body).toContain('端到端回执正文 alpha');
  });

  it('dedup 重发：回执说没写，磁盘正文与分数都不变', async () => {
    await handleTool('save_memory', {
      content: '端到端回执正文 beta', topic: 'receipt-dedup',
    }, ctx);
    const before = readEntryFile(index.pathByTopic('receipt-dedup')!);
    const r = await handleTool('save_memory', {
      content: '端到端回执正文 beta', topic: 'receipt-dedup',
    }, ctx);
    const text = textOf(r);
    expect(text).toContain('nothing was written again');
    expect(text).not.toContain('rescored');
    expect((r.structuredContent as any).status).toBe('deduped');
    const after = readEntryFile(index.pathByTopic('receipt-dedup')!);
    expect(after?.body).toBe(before?.body);
    expect(after?.fm.confidence).toBe(before?.fm.confidence);
  });

  it('dedup 命中磁盘上的低分条目：回执报磁盘分，不报本次假设的 0.9', async () => {
    // 模拟 omem process 留下的 0.35 条目。save_memory 不带 evidence，
    // 因此这里不会触发 rescore，只走普通 dedup——回执必须说实话。
    commitEntry(home, defaultConfig(), index, {
      content: '历史低分正文 gamma',
      topic: 'receipt-low-score',
      type: 'fact',
      source: 'agent',
      confidence: 0.35,
    }, { dryRun: false, refreshIndex: false, refreshGuide: false });
    expect(readEntryFile(index.pathByTopic('receipt-low-score')!)?.fm.confidence).toBe(0.35);

    const r = await handleTool('save_memory', {
      content: '历史低分正文 gamma', topic: 'receipt-low-score',
    }, ctx);
    expect((r.structuredContent as any).status).toBe('deduped');
    expect((r.structuredContent as any).confidence).toBe(0.35);
    expect(textOf(r)).not.toContain('rescored');
    expect(readEntryFile(index.pathByTopic('receipt-low-score')!)?.fm.confidence).toBe(0.35);
  });

  it('覆盖写入：回执说 Updated，落盘换成新正文', async () => {
    await handleTool('save_memory', { content: '端到端回执正文 v1', topic: 'receipt-update' }, ctx);
    const r = await handleTool('save_memory', { content: '端到端回执正文 v2', topic: 'receipt-update' }, ctx);
    expect(textOf(r)).toContain('Updated (topic: receipt-update');
    expect((r.structuredContent as any).updated).toBe(true);
    const saved = readEntryFile(index.pathByTopic('receipt-update')!);
    expect(saved?.body).toContain('v2');
    expect(saved?.body).not.toContain('v1');
    expect(saved?.fm.confidence).toBe(0.9);
  });
});
