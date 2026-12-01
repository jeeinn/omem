// 会话原文检索的片段（审查二-6③）：FTS 路径有 snippet()，LIKE 兜底路径此前只有注释、没有实现。
// 2 字中文查询恰好走 LIKE 兜底——没有片段的话，调用方拿到的就只剩一个文件路径。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { OmemIndex } from '../../src/core/index.js';
import { manualSnippet, searchSessions, searchSessionsPage } from '../../src/core/search.js';
import { makeHome, cleanupHome } from './helpers.js';

let home: string;
let index: OmemIndex;

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
  const dir = join(home, 'sessions', 'claude-code');
  mkdirSync(dir, { recursive: true });
  const filler = '这是与命中位置无关的前后文，用来验证片段只截取命中附近的一段。'.repeat(6);
  writeFileSync(
    join(dir, 'sess-snip-1.md'),
    [
      '---', 'agent: claude-code', 'session_id: sess-snip-1', 'project: local:cafe1234',
      'started: 2026-10-16T00:00:00.000Z', 'ended: 2026-10-16T00:00:00.000Z',
      'messages: 1', 'content_hash: snip-1', '---', '',
      '## user',
      `${filler}关键约定：灰度发布先跑满二十四小时。`,
      filler,
      '',
    ].join('\n'),
  );
  index.catchUp();
  index.rebuild();
});

afterEach(() => {
  index.close();
  cleanupHome(home);
});

describe('manualSnippet', () => {
  it('截取命中位置附近的上下文，长度按 code point 算', () => {
    const text = '前'.repeat(200) + '命中词在这里' + '后'.repeat(200);
    const s = manualSnippet(text, '命中词', 20);
    expect(s).toContain('命中词在这里');
    expect([...s].length).toBeLessThan(80);
    expect(s.startsWith('…')).toBe(true);
    expect(s.endsWith('…')).toBe(true);
  });

  it('大小写不敏感（对齐 SQLite LIKE），命中在开头或结尾时不加对应省略号', () => {
    expect(manualSnippet('Deploy the Ring app', 'deploy', 40)).toBe('Deploy the Ring app');
    expect(manualSnippet('开头就命中，后面跟着一长串无关文字内容', '开头就命中', 6)).toContain('开头就命中');
  });

  it('needle 不在文本里时返回空串，而不是整篇', () => {
    expect(manualSnippet('some content', 'absent')).toBe('');
    expect(manualSnippet('', 'anything')).toBe('');
  });
});

describe('searchSessions LIKE 兜底路径', () => {
  it('2 字中文查询也带回命中片段', () => {
    const hits = searchSessions(index, '灰度', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].snippet).toBeTruthy();
    expect(hits[0].snippet).toContain('灰度');
  });

  it('FTS 路径的片段不自带『』标记（标记由渲染层统一加，避免套两层）', () => {
    const hits = searchSessions(index, '灰度发布先跑满二十四小时', 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].snippet).toBeTruthy();
    expect(hits[0].snippet).not.toContain('『');
  });

  // P2-2：命中计数从 split() 改成 indexOf 循环（零分配），排序语义必须不变：
  // 同一个词出现更多的会话仍然排前面。
  it('命中次数更多的会话排在前面（计数改零分配后排序语义不变）', () => {
    const dir = join(home, 'sessions', 'claude-code');
    writeFileSync(
      join(dir, 'sess-snip-2.md'),
      [
        '---', 'agent: claude-code', 'session_id: sess-snip-2', 'project: local:cafe1234',
        'started: 2026-10-17T00:00:00.000Z', 'ended: 2026-10-17T00:00:00.000Z',
        'messages: 1', 'content_hash: snip-2', '---', '',
        '## user',
        '灰度 灰度 灰度 灰度发布先跑满二十四小时。',
        '',
      ].join('\n'),
    );
    index.catchUp();
    index.rebuild();
    const hits = searchSessions(index, '灰度', 5);
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[0].session_key).toBe('claude-code:sess-snip-2');
  });

  it('默认严格 AND；CLI/MCP 的 relax 才按命中词回退，摘录用真正出现的词', () => {
    const dir = join(home, 'sessions', 'claude-code');
    writeFileSync(
      join(dir, 'sess-knee.md'),
      [
        '---', 'agent: claude-code', 'session_id: sess-knee', 'project: local:cafe1234',
        'started: 2026-10-18T00:00:00.000Z', 'ended: 2026-10-18T00:00:00.000Z',
        'messages: 1', 'content_hash: knee', '---', '',
        '## user',
        '膝盖康复计划先做静蹲。',
        '',
      ].join('\n'),
    );
    index.catchUp();
    index.rebuild();
    expect(searchSessions(index, '健康 膝盖', 5)).toEqual([]);
    const page = searchSessionsPage(index, '健康 膝盖', 5, { relax: true });
    expect(page.relaxed).toBe(true);
    expect(page.hits.map((h) => h.session_key)).toContain('claude-code:sess-knee');
    const knee = page.hits.find((h) => h.session_key === 'claude-code:sess-knee');
    expect(knee?.snippet).toContain('膝盖');
  });
});
