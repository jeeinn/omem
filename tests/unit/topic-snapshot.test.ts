// S5：主题快照只有一处定义。
//
// 加工侧（全文注入 + 跨项目词表）与清单侧（PROCESS.md 的 `## Topics`）此前各扫一遍目录，
// 字段口径随即分叉：一边有 domain 没 created，另一边相反。这里钉住快照本身，
// 以及「清单只是快照的字段投影」这件事。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { OmemIndex } from '../../src/core/index.js';
import { writeEntry } from '../../src/core/store.js';
import { newFrontmatter } from '../../src/core/entry.js';
import { loadTopicSnapshot } from '../../src/process/topics.js';
import { collectExistingTopics } from '../../src/process/guide.js';
import { makeHome, cleanupHome } from './helpers.js';

let home: string;
let index: OmemIndex;

function add(topic: string, body: string, fm: Record<string, unknown> = {}) {
  const entry = { fm: newFrontmatter({ topic, type: 'fact', domain: 'coding', ...fm }), body };
  const { path, content } = writeEntry(home, entry);
  index.upsert(entry, path, content);
  return entry;
}

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
});
afterEach(() => {
  index.close();
  cleanupHome(home);
});

describe('topic snapshot', () => {
  it('带齐加工侧与清单侧各自需要的字段', () => {
    add('alpha', '第一份正文', { project: 'proj-a', confidence: 0.8 });
    const [snap] = loadTopicSnapshot(home);

    expect(snap.topic).toBe('alpha');
    expect(snap.domain).toBe('coding');
    expect(snap.project).toBe('proj-a');
    expect(snap.confidence).toBe(0.8);
    expect(snap.created).toBeTruthy();
    // 加工侧要注入全文，所以正文必须在快照里
    expect(snap.content).toContain('第一份正文');
  });

  it('同 topic 多份 active 取 created 最新的一份', () => {
    // 不同 domain 才能落成两份同 topic 文件（正常写入不会产生这种形态）
    add('dup-topic', '旧的一份', { domain: 'coding', created: '2026-01-01T00:00:00.000Z' });
    add('dup-topic', '新的一份', { domain: 'general', created: '2026-06-01T00:00:00.000Z' });

    const snap = loadTopicSnapshot(home);
    expect(snap).toHaveLength(1);
    expect(snap[0].content).toContain('新的一份');
    expect(snap[0].created.startsWith('2026-06-01')).toBe(true);
  });

  it('按 created 从新到旧排序（词表截断要有确定顺序）', () => {
    add('older', '正文', { created: '2026-01-01T00:00:00.000Z' });
    add('newer', '正文', { created: '2026-09-01T00:00:00.000Z' });
    add('middle', '正文', { created: '2026-05-01T00:00:00.000Z' });

    expect(loadTopicSnapshot(home).map((t) => t.topic)).toEqual(['newer', 'middle', 'older']);
  });

  it('清单侧只是快照的字段投影：topic 集合与 project 一致', () => {
    add('one', '正文', { project: 'proj-a' });
    add('two', '正文', { project: 'proj-b' });
    add('three', '正文');

    const snap = loadTopicSnapshot(home);
    const listed = collectExistingTopics(home);
    expect(listed.map((t) => t.name)).toEqual(snap.map((t) => t.topic));
    expect(listed.map((t) => t.project)).toEqual(snap.map((t) => t.project));
  });
});
