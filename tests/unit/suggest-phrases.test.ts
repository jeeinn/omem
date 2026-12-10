// F-01：从本批会话的 user 段抽「可逐字 grep 命中」的短语作为建议查询。
// 零依赖、确定性、不语义裁定（AGENTS.md：语义归 Agent，这里只做切分与计数）。
import { describe, it, expect } from 'vitest';
import { suggestSearchPhrases } from '../../src/collect/session-store.js';

describe('suggestSearchPhrases', () => {
  it('returns verbatim substrings of the user text, never assistant text', () => {
    const bodies = [
      '## user\n镜像拉取失败，改用国内源后恢复\n\n## assistant\n这是助手的回答不应出现',
    ];
    const out = suggestSearchPhrases(bodies);
    expect(out.length).toBeGreaterThan(0);
    for (const phrase of out) {
      expect(bodies[0]).toContain(phrase);
      expect(phrase).not.toContain('助手');
    }
  });

  it('ranks phrases that recur across sessions higher', () => {
    const bodies = [
      '## user\n连接池上限 20 超过就排队\n\n## user\n连接池上限 20 别盲调大',
      '## user\n连接池上限 20 生产环境配置',
    ];
    const out = suggestSearchPhrases(bodies);
    expect(out[0]).toContain('连接池上限');
  });

  it('caps at three and de-duplicates', () => {
    const bodies = [
      '## user\n甲短语重复测试内容\n乙短语重复测试内容\n丙短语重复测试内容\n丁短语重复测试内容',
    ];
    const out = suggestSearchPhrases(bodies);
    expect(out.length).toBeLessThanOrEqual(3);
    expect(new Set(out).size).toBe(out.length);
  });

  it('drops metadata fences, commands and too-short fragments', () => {
    const bodies = [
      '## user\nConversation info (untrusted reference metadata):\nfoo\nnpm install -g @jeeinn/omem\n的\n一个足够长的正常短语用于检索',
    ];
    const out = suggestSearchPhrases(bodies);
    expect(out.join(' ')).not.toContain('Conversation info');
    expect(out.join(' ')).not.toContain('npm install');
    expect(out.every((p) => [...p].length >= 4)).toBe(true);
  });

  it('is empty for no sessions or user text only made of stopwords', () => {
    expect(suggestSearchPhrases([])).toEqual([]);
    expect(suggestSearchPhrases(['## user\n的 了 吗 呢'])).toEqual([]);
  });

  it('is deterministic across runs and input order', () => {
    const a = ['## user\n甲短语测试内容一\n乙短语测试内容二'];
    const b = ['## user\n乙短语测试内容二\n甲短语测试内容一'];
    expect(suggestSearchPhrases(a)).toEqual(suggestSearchPhrases(a));
    expect(suggestSearchPhrases(a)).toEqual(suggestSearchPhrases(b));
  });
});
