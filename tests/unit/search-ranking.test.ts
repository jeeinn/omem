// 检索排序的性质用例（v0.8.0 检索排序改造，C1）。
//
// 为什么先写它们：现行排序 `score = hits*1000 + confidence*100` 有三个可测缺陷——
// 词频不参与（tf 完全被忽略）、confidence 在 hits 不同时影响为 0、stale ×0.5 实际只有 3.8%。
// 这里把三条钉成断言，改造前必须是红的，否则说明缺陷不存在、我们不该动它。
//
// 约定：全部使用构造语料。真实语料上的文档对边际只有 1.04–1.14，做门禁会 flaky
// （见 docs/omem-v0.8.0-检索排序改造.md §2.2）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { OmemIndex } from '../../src/core/index.js';
import { commitEntry } from '../../src/core/commit.js';
import { defaultConfig } from '../../src/core/config.js';
import { updateTopic } from '../../src/core/store.js';
import { searchEntriesPage, idf, tfWeight } from '../../src/core/search.js';
import { makeHome, cleanupHome } from './helpers.js';

let home: string;
let index: OmemIndex;

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
});
afterEach(() => {
  index.close();
  cleanupHome(home);
});

function write(content: string, topic: string, confidence = 0.55): void {
  const r = commitEntry(home, defaultConfig(), index, {
    content,
    type: 'fact',
    topic,
    source: 'agent',
    confidence,
  });
  expect(r.status).toBe('written');
}

/** commitEntry 恒置 status=active，造真 stale 只能走 updateTopic + upsert（golden-search 同款）。 */
function cool(topic: string): void {
  const cooled = updateTopic(home, topic, (fm) => { fm.status = 'stale'; })!;
  index.upsert(cooled.entry, cooled.path, readFileSync(cooled.path, 'utf8'));
}

describe('ranking: 词频（D1）', () => {
  it('同 hits 时词频高的文档排在词频低的之前', () => {
    // 6 篇都只命中「连接池」这一个词（hits=1），只有词频不同。
    // 深文档置信度更低：现行实现只比置信度，会把它排到最后——这让红是可复现的，
    // 而不是依赖 last_confirmed 并列后的 readdir 序。
    write(`连接池调优\n${Array(40).fill('连接池参数').join('\n')}`, 'zz-deep', 0.55);
    for (let i = 1; i <= 5; i++) write(`连接池 第${i}条`, `aa-pass-${i}`, 0.8);

    const rows = searchEntriesPage(index, { query: '连接池', limit: 10 }).rows;
    expect(rows[0].topic).toBe('zz-deep');
  });
});

describe('ranking: 稀有度（IDF）', () => {
  it('同 hits 下稀有词命中排在高频词命中之前', () => {
    // 8 篇含常见词「部署」，1 篇含稀有词「灰度」；稀有词文档置信度更低。
    // 严格 AND 无命中 → OR 回退，两边的 hits 都是 1，现行实现只比置信度 → 常见词赢。
    for (let i = 1; i <= 8; i++) write(`部署流程 第${i}条`, `deploy-${i}`, 0.55);
    write('灰度发布', 'aa-rare', 0.35);

    const page = searchEntriesPage(index, { query: '部署 灰度', limit: 10 });
    expect(page.relaxed).toBe(true);
    expect(page.rows[0].topic).toBe('aa-rare');
  });
});

describe('ranking: 置信度与 stale', () => {
  it('同词频时置信度高的在前（守住既有语义，防回归）', () => {
    write('连接池参数说明甲', 'aa-low', 0.35);
    write('连接池参数说明乙', 'zz-high', 0.9);

    const rows = searchEntriesPage(index, { query: '连接池', limit: 10 }).rows;
    expect(rows[0].topic).toBe('zz-high');
  });

  it('stale 的降权幅度是 31% 的乘子，不足以抹平 14 倍的词频差', () => {
    // 等词频下「active 胜 stale」在新旧实现里都成立（乘子的 +0.5 底数与旧式的 +1000 偏移等价），
    // 所以降权幅度只能通过词频差观测：
    //   旧式：1000 + conf·0.5·100 → 1040 vs 1055，降权实际只有 3.8%，浅层 active 无条件赢；
    //   新式：(0.5 + conf·w)·Σidf·tf → 0.9·2.51 vs 1.05·1.70，深度 stale 仍胜出。
    // 这就是「可检索性衰减而非删除」应有的语义：冷却打折，但不把一条更相关的文档判死。
    write(`连接池调优\n${Array(40).fill('连接池参数').join('\n')}`, 'zz-stale-deep', 0.8);
    cool('zz-stale-deep');
    write('连接池 浅层提及', 'aa-active-shallow', 0.55);

    const rows = searchEntriesPage(index, { query: '连接池', limit: 10, staleWeight: 0.5 }).rows;
    expect(rows[0].topic).toBe('zz-stale-deep');
  });

  it('staleWeight=1 时高置信度的 stale 仍可排第一（消融反向锚点）', () => {
    write('连接池参数说明（现行）', 'pool-active', 0.55);
    write('连接池参数说明（旧版）', 'pool-cooled', 0.9);
    cool('pool-cooled');

    const rows = searchEntriesPage(index, { query: '连接池', limit: 10, staleWeight: 1 }).rows;
    expect(rows[0].topic).toBe('pool-cooled');
  });
});

describe('ranking: 确定性', () => {
  it('三键全并列时按 topic 升序，形成全序', () => {
    // 同一置信度、同一词频（措辞不同以免去重），并把 last_confirmed 钉成同一时刻，
    // 让前三个键真正并列：现行实现此时落到 readdir 序（跨机器不确定），改造后落到 topic。
    const topics = ['cc-three', 'aa-one', 'bb-two'];
    for (const [t, s] of [['cc-three', '三'], ['aa-one', '一'], ['bb-two', '二']] as const) {
      write(`连接池参数说明${s}`, t);
      const pinned = updateTopic(home, t, (fm) => { fm.last_confirmed = '2026-01-01T00:00:00.000Z'; })!;
      index.upsert(pinned.entry, pinned.path, readFileSync(pinned.path, 'utf8'));
    }

    const rows = searchEntriesPage(index, { query: '连接池', limit: 10 }).rows;
    expect(rows.map((r) => r.topic)).toEqual([...topics].sort());
  });

  it('同一 query 连跑三次，顺序完全一致', () => {
    write('连接池参数说明', 'aa-one');
    write('连接池调优笔记', 'bb-two');
    const seq = () =>
      searchEntriesPage(index, { query: '连接池', limit: 10 }).rows.map((r) => r.topic).join(',');
    const first = seq();
    expect(seq()).toBe(first);
    expect(seq()).toBe(first);
  });
});

describe('ranking: 打分函数的可复算性（白盒）', () => {
  it('idf 对 df 单调递减，且任何 df 下都为正', () => {
    // raw 形式 ln((N-df+0.5)/(df+0.5)) 在 df > N/2 时会转负，这条钉住 Lucene 形式。
    const n = 100;
    let prev = Number.POSITIVE_INFINITY;
    for (const df of [1, 2, 5, 25, 50, 99, 100]) {
      const v = idf(n, df);
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThan(prev);
      prev = v;
    }
  });

  it('tfWeight 在 tf=1 时归一为 1，且饱和不线性增长', () => {
    expect(tfWeight(1)).toBeCloseTo(1, 10);
    expect(tfWeight(40) / tfWeight(3)).toBeLessThan(1.6);
    expect(tfWeight(400) / tfWeight(40)).toBeLessThan(1.05);
  });
});

describe('ranking: 边界与不变量', () => {
  it('单文档库：分数有限、不产生 NaN', () => {
    write('连接池参数说明', 'only-one');
    const page = searchEntriesPage(index, { query: '连接池', limit: 10 });
    expect(page.matched).toBe(1);
    expect(page.rows).toHaveLength(1);
    expect(Number.isFinite(page.rows[0].rank as number)).toBe(true);
  });

  it('全库无该词：matched=0，不抛错', () => {
    write('连接池参数说明', 'only-one');
    const page = searchEntriesPage(index, { query: '完全不存在的词组', limit: 10 });
    expect(page.matched).toBe(0);
    expect(page.rows).toEqual([]);
  });

  it('空 query 且无 topic 返回空', () => {
    write('连接池参数说明', 'only-one');
    const page = searchEntriesPage(index, { query: '', limit: 10 });
    expect(page.matched).toBe(0);
    expect(page.rows).toEqual([]);
  });

  it('纯 topic 查询返回该主题活文档，不受打分过滤', () => {
    // topic 是身份：一个主题只有一份活文档，所以这里断言的是「tokens=[] 分支不按分数过滤」。
    write('连接池参数说明', 'pool-tuning');
    write('别的主题', 'other');
    const page = searchEntriesPage(index, { query: '', topic: 'pool-tuning', limit: 10 });
    expect(page.matched).toBe(1);
    expect(page.rows[0].topic).toBe('pool-tuning');
  });

  it('matched 不受 limit 影响（命中集合不变）', () => {
    write('连接池参数说明', 'aa-one');
    write('连接池调优笔记', 'bb-two');
    const page = searchEntriesPage(index, { query: '连接池', limit: 1 });
    expect(page.matched).toBe(2);
    expect(page.rows).toHaveLength(1);
  });

  it('中文整句的 token 与命中数保持不变', () => {
    write('本周工作：把桥接包接进中枢。', 'work-log');
    write('在做的项目清单：omem、matea。', 'project-list');
    const page = searchEntriesPage(index, { query: '我最近的工作都有哪些项目？', limit: 10 });
    expect(page.tokens).toEqual(['工作', '项目']);
    expect(page.relaxed).toBe(true);
    expect(page.matched).toBe(2);
  });
});
