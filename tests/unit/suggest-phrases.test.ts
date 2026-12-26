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

  // F-01 真实语料回归：独立 flag、纯数字/年份、无语义符号串当查询只会零命中。
  it('drops standalone CLI flags (-x / --long)', () => {
    const bodies = [
      '## user\ntsc --noEmit 通过\n--limit 20 不够\n-verbose 也试过\n镜像拉取失败改用国内源后恢复',
    ];
    const out = suggestSearchPhrases(bodies);
    expect(out.join(' ')).not.toContain('--noEmit');
    expect(out.join(' ')).not.toContain('--limit');
    expect(out.join(' ')).not.toContain('-verbose');
    expect(out).toContain('镜像拉取失败改用国内源后恢复');
  });

  it('drops pure numbers and years', () => {
    const bodies = [
      '## user\n2026 年开始用 omem\n1000 次请求都超时\n连接池上限 20 超过就排队\n生产环境配置需要复核',
    ];
    const out = suggestSearchPhrases(bodies);
    expect(out).not.toContain('2026');
    expect(out).not.toContain('1000');
    expect(out).not.toContain('20');
    expect(out.join(' ')).toMatch(/连接池上限|生产环境配置/);
  });

  it('drops punctuation-only fragments', () => {
    const bodies = ['## user\n==== 分隔符 ====\n正常短语用于检索测试内容'];
    const out = suggestSearchPhrases(bodies);
    expect(out.join(' ')).not.toContain('====');
    expect(out).toContain('正常短语用于检索测试内容');
  });

  it('keeps phrases that mix digits with words', () => {
    const bodies = ['## user\n连接池上限 20 生产环境配置\njwt refresh token 失效排查记录'];
    const out = suggestSearchPhrases(bodies);
    expect(out.join(' ')).toMatch(/连接池上限|refresh token/);
  });

  // 第二轮真实语料：引号粘连与破折号开头的碎片。
  it('splits on quotes and dashes, never emits leading-punctuation fragments', () => {
    const bodies = [
      `## user\n先跑 omem process --setup' 再验证\n'omem' 这个命令要装\n——把「零默认模型」从「功能缺失」重新讲成「用户主权」\n镜像拉取失败改用国内源后恢复`,
    ];
    const out = suggestSearchPhrases(bodies);
    const all = out.join(' ');
    expect(all).not.toContain('--setup');
    expect(all).not.toMatch(/^['\"—-]/);
    expect(all).not.toContain('——把');
    expect(out).toContain('镜像拉取失败改用国内源后恢复');
  });

  // 第三轮真实语料：markdown 标题/引用/包名的碎片。
  it('drops markdown decoration and @-mentions', () => {
    const bodies = [
      `## user\n§五变更管理登记如下\n@jeeinn 这个包要装\n**北极星指标** 是命中率\n镜像拉取失败改用国内源后恢复`,
    ];
    const out = suggestSearchPhrases(bodies);
    const all = out.join(' ');
    expect(all).not.toContain('§');
    expect(all).not.toContain('@jeeinn');
    expect(all).not.toContain('**');
    expect(out).toContain('镜像拉取失败改用国内源后恢复');
  });

  it('splits on flow-diagram arrows', () => {
    const bodies = [`## user\n→静默窗→复扫→硬上限退出→本地提交\n镜像拉取失败改用国内源后恢复`];
    const out = suggestSearchPhrases(bodies);
    expect(out.join(' ')).not.toContain('→');
    expect(out).toContain('镜像拉取失败改用国内源后恢复');
  });

  it('drops comparison operators with numbers', () => {
    const bodies = [`## user\n零命中 >15% 且 >1/3 可用别名救回\n文档数 >3000 触发缓存\n镜像拉取失败改用国内源后恢复`];
    const out = suggestSearchPhrases(bodies);
    const all = out.join(' ');
    expect(all).not.toContain('>15');
    expect(all).not.toContain('>3000');
    expect(out).toContain('镜像拉取失败改用国内源后恢复');
  });

  it('drops UUIDs and splits on comparison symbols', () => {
    const bodies = [
      `## user\n≤硬上限退出 就算完成\n消息 id 01a25ef8-784b-7830-82a3-798369247b8e 对应那条\n镜像拉取失败改用国内源后恢复`,
    ];
    const out = suggestSearchPhrases(bodies);
    const all = out.join(' ');
    expect(all).not.toContain('≤');
    expect(all).not.toContain('01a25ef8');
    expect(out).toContain('镜像拉取失败改用国内源后恢复');
  });

  it('drops short numeric-with-unit values', () => {
    const bodies = [
      `## user\n排序 1-2ms 端到端 100-500\n命中率 100% 版本 v0.8.0\n镜像拉取失败改用国内源后恢复`,
    ];
    const out = suggestSearchPhrases(bodies);
    const all = out.join(' ');
    expect(all).not.toContain('1-2ms');
    expect(all).not.toContain('100-500');
    expect(all).not.toContain('100%');
    expect(out).toContain('镜像拉取失败改用国内源后恢复');
  });

  it('splits on list numbering glued to text', () => {
    const bodies = [`## user\n①主验收 是 CI 可复现\n1护栏一条 要收紧\n镜像拉取失败改用国内源后恢复`];
    const out = suggestSearchPhrases(bodies);
    const all = out.join(' ');
    expect(all).not.toContain('①');
    expect(all).not.toContain('1护栏');
    expect(out).toContain('镜像拉取失败改用国内源后恢复');
  });

  // 脱敏后的 sk-ant-***REDACTED*** 被 `*` 切开会得到 sk-ant- / REDACTED——绝不能进 Next。
  it('never suggests redaction residue from redactSecrets placeholders', () => {
    const bodies = [
      '## user\n注意我的 API key 是 sk-ant-***REDACTED*** 别提交到 git\n踩坑记录：部署时 docker 镜像构建失败，改用国内镜像源解决',
    ];
    const out = suggestSearchPhrases(bodies);
    const all = out.join(' ');
    expect(all).not.toMatch(/REDACTED/i);
    expect(all).not.toContain('sk-ant-');
    expect(out.join(' ')).toMatch(/docker|镜像|国内/);
  });
});
