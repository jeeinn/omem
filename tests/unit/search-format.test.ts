// 零命中提示必须与多词回退契约一致：全词优先、否则部分匹配并标记。
import { describe, it, expect } from 'vitest';
import { formatNoHits, PARTIAL_MATCH_LINE } from '../../src/core/search-format.js';

describe('formatNoHits: zero-hit tip follows the relaxed search contract', () => {
  it('describes full-match priority and partial fallback, not strict AND', () => {
    const lines = formatNoHits({ query: '健康 心脏', normalizedQuery: '健康 心脏' });
    const tip = lines.find((l) => l.startsWith('Tip: words')) ?? '';
    expect(tip).toContain('A result containing every word ranks first');
    expect(tip).toContain('partial matches are returned and marked');
    expect(tip).not.toContain('every word must match');
    expect(tip).not.toContain('substring AND');
  });

  it('still reports the tokens actually searched', () => {
    const lines = formatNoHits({ query: '我最近的工作都有哪些项目', normalizedQuery: '最近 工作 项目' });
    expect(lines.some((l) => l.startsWith('Interpreted as:'))).toBe(true);
    expect(lines.join('\n')).toContain('最近 工作 项目');
  });

  it('never prints the partial-match line when there are zero hits', () => {
    expect(formatNoHits({ query: '不存在的词xyz' }).join('\n')).not.toContain(PARTIAL_MATCH_LINE);
  });

  it('keeps CLI and MCP archive hints distinct', () => {
    expect(formatNoHits({ query: 'x' }, { cli: true }).join('\n')).toContain('--all');
    expect(formatNoHits({ query: 'x' }).join('\n')).toContain('pass status');
  });
});
