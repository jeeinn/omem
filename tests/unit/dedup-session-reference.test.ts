// S3 A′：去重命中时的「记一笔会话引用」。
//
// 要守的边界只有两条：
//   1. 自动抽取路径（source: 'llm'）必须留下 source_sessions —— 否则队列记 api_state ok、
//      PROCESS.md 却仍然把这条会话当待办，两边长期分叉。
//   2. manual 路径（save_memory / omem add）必须保持「什么都没写」—— 那条回执是 Agent
//      侧的承诺，不能因为补引用方便就顺手改掉。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, statSync } from 'node:fs';
import { OmemIndex } from '../../src/core/index.js';
import { commitEntry } from '../../src/core/commit.js';
import { defaultConfig } from '../../src/core/config.js';
import { tailLog } from '../../src/core/log.js';
import { makeHome, cleanupHome } from './helpers.js';

let home: string;
let index: OmemIndex;
const config = defaultConfig();
const CONTENT = '连接池上限调到 20，超过排队（自动抽取去重用例）';

function input(over: Record<string, unknown> = {}) {
  return {
    content: CONTENT,
    type: 'fact' as const,
    domain: 'coding',
    tags: [],
    topic: 'pool-limit',
    source: 'llm' as const,
    confidence: 0.55,
    session_id: 'sess-a',
    ...over,
  };
}

function bodyOf(text: string): string {
  const parts = text.split(/^---$/m);
  return parts.slice(2).join('---');
}

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
});
afterEach(() => {
  index.close();
  cleanupHome(home);
});

describe('dedup: 会话引用补记（S3 A′）', () => {
  it('llm 路径去重命中 → 追加 source_sessions，正文与分数不动', () => {
    const first = commitEntry(home, config, index, input());
    expect(first.status).toBe('written');
    const before = readFileSync(first.path!, 'utf8');

    const second = commitEntry(home, config, index, input({ session_id: 'sess-b' }));
    expect(second.status).toBe('deduped');
    expect(second.referenced).toEqual({ session_id: 'sess-b', applied: true });

    const after = readFileSync(second.path!, 'utf8');
    expect(after).toContain('sess-b');
    expect(after).toMatch(/^confidence: 0\.55$/m);
    // 只动 frontmatter：正文逐字相同
    expect(bodyOf(after)).toBe(bodyOf(before));
    // 审计日志能说清这次写的是「引用」而不是「正文」
    const events = tailLog(home, 50).map((l) => JSON.parse(l));
    expect(events.some((e) => e.reason === 'session-reference' && e.session_id === 'sess-b')).toBe(true);
  });

  it('manual 路径去重仍然「什么都没写」', () => {
    const first = commitEntry(home, config, index, input({ source: 'manual' }));
    const before = readFileSync(first.path!, 'utf8');
    const mtime = statSync(first.path!).mtimeMs;

    const second = commitEntry(home, config, index, input({ source: 'manual', session_id: 'sess-b' }));
    expect(second.status).toBe('deduped');
    expect(second.referenced).toBeUndefined();
    expect(readFileSync(first.path!, 'utf8')).toBe(before);
    expect(statSync(first.path!).mtimeMs).toBe(mtime);
  });

  it('引用已经在册 → 不重复写盘', () => {
    const first = commitEntry(home, config, index, input({ session_id: 'sess-a' }));
    const mtime = statSync(first.path!).mtimeMs;

    const again = commitEntry(home, config, index, input({ session_id: 'sess-a' }));
    expect(again.status).toBe('deduped');
    expect(again.referenced).toBeUndefined();
    expect(statSync(first.path!).mtimeMs).toBe(mtime);
  });

  it('dry-run 只报告「会记引用」，不动文件', () => {
    const first = commitEntry(home, config, index, input());
    const before = readFileSync(first.path!, 'utf8');

    const preview = commitEntry(home, config, index, input({ session_id: 'sess-b' }), { dryRun: true });
    expect(preview.referenced).toEqual({ session_id: 'sess-b', applied: false });
    expect(readFileSync(first.path!, 'utf8')).toBe(before);
  });
});
