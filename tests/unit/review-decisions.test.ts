// applyReviewDecisions：批量纠正（confirm / dismiss / stale）。
// assent / requireRead 分级落章已随 review --ui 删除。
//
// 重点盯：过目到 0.9、不整批回滚、顺序与去重、热层重建。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { OmemIndex } from '../../src/core/index.js';
import { findByTopic, moveToArchive, writeEntry } from '../../src/core/store.js';
import { newFrontmatter } from '../../src/core/entry.js';
import type { Frontmatter } from '../../src/core/entry.js';
import { applyReviewDecisions, generateMemoryIndex } from '../../src/core/lifecycle.js';
import { files } from '../../src/core/paths.js';
import { makeHome, cleanupHome } from './helpers.js';

let home: string;
let index: OmemIndex;

function add(id: string, body: string, fm: Partial<Frontmatter> = {}): void {
  const e = { fm: newFrontmatter({ topic: id, type: 'fact', domain: 'coding', ...fm }), body };
  const { path, content } = writeEntry(home, e);
  index.upsert(e, path, content);
}

function fmOf(id: string): Frontmatter {
  const loc = findByTopic(home, id, { includeArchived: true });
  if (!loc) throw new Error(`missing fixture ${id}`);
  return loc.entry.fm;
}

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
});

afterEach(() => {
  index.close();
  cleanupHome(home);
});

describe('applyReviewDecisions: confirm', () => {
  it('confirm → 过目：confidence 0.9, confirmations+1, last_confirmed 刷新', () => {
    add('2026-10-27-aaaaaa', '结论 A', { confidence: 0.55, last_confirmed: '2020-01-01T00:00:00.000Z' });

    const out = applyReviewDecisions(home, index, [{ topic: '2026-10-27-aaaaaa', action: 'confirm' }]);

    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ status: 'ok', applied: 'confirm', requested: 'confirm' });
    const fm = fmOf('2026-10-27-aaaaaa');
    expect(fm.confidence).toBe(0.9);
    expect(fm.confirmations).toBe(1);
    expect(Date.parse(fm.last_confirmed)).toBeGreaterThan(Date.parse('2020-01-01T00:00:00.000Z'));
    expect(fm.tags).not.toContain('assent');
  });

  it('已归档的条目 confirm → skipped', () => {
    add('2026-10-27-hhhhhh', '已归档');
    moveToArchive(home, '2026-10-27-hhhhhh');

    const out = applyReviewDecisions(home, index, [{ topic: '2026-10-27-hhhhhh', action: 'confirm' }]);

    expect(out[0].status).toBe('skipped');
    expect(out[0].reason).toContain('archived');
  });

  it('已冷却的条目 confirm → skipped（不复活）', () => {
    add('2026-10-27-stale1', '冷却中', { confidence: 0.55 });
    applyReviewDecisions(home, index, [{ topic: '2026-10-27-stale1', action: 'stale' }]);

    const out = applyReviewDecisions(home, index, [{ topic: '2026-10-27-stale1', action: 'confirm' }]);
    expect(out[0].status).toBe('skipped');
    expect(out[0].reason).toContain('stale');
    expect(fmOf('2026-10-27-stale1').confidence).toBe(0.55);
  });
});

describe('applyReviewDecisions: dismiss / stale', () => {
  it('dismiss → status=archived 且文件移入 archive/', () => {
    add('2026-10-27-iiiiii', '要归档的结论');
    const before = findByTopic(home, '2026-10-27-iiiiii')!;

    const out = applyReviewDecisions(home, index, [{ topic: '2026-10-27-iiiiii', action: 'dismiss' }]);

    expect(out[0]).toMatchObject({ status: 'ok', applied: 'dismiss' });
    const after = findByTopic(home, '2026-10-27-iiiiii', { includeArchived: true })!;
    expect(after.entry.fm.status).toBe('archived');
    expect(after.location).toBe('archive');
    expect(after.path).not.toBe(before.path);
    expect(index.getByTopic('2026-10-27-iiiiii')?.status).toBe('archived');
  });

  it('重复 dismiss（已归档）→ skipped', () => {
    add('2026-10-27-jjjjjj', '已归档的');
    moveToArchive(home, '2026-10-27-jjjjjj');

    const out = applyReviewDecisions(home, index, [{ topic: '2026-10-27-jjjjjj', action: 'dismiss' }]);

    expect(out[0].status).toBe('skipped');
    expect(out[0].reason).toContain('already archived');
  });

  it('stale → status=stale，文件不动', () => {
    add('2026-10-27-kkkkkk', '要冷却的');
    const before = findByTopic(home, '2026-10-27-kkkkkk')!;

    const out = applyReviewDecisions(home, index, [{ topic: '2026-10-27-kkkkkk', action: 'stale' }]);

    expect(out[0]).toMatchObject({ status: 'ok', applied: 'stale' });
    const after = findByTopic(home, '2026-10-27-kkkkkk')!;
    expect(after.entry.fm.status).toBe('stale');
    expect(after.path).toBe(before.path);
  });
});

describe('applyReviewDecisions: 批量语义', () => {
  it('不存在的 id → status=missing，不影响同批其他条目', () => {
    add('2026-10-27-mmmmmm', '存在的');

    const out = applyReviewDecisions(home, index, [
      { topic: '2026-10-27-mmmmmm', action: 'confirm' },
      { topic: '2026-10-27-nope', action: 'confirm' },
    ]);

    expect(out[0].status).toBe('ok');
    expect(out[1]).toMatchObject({ status: 'missing', applied: 'skipped' });
    expect(fmOf('2026-10-27-mmmmmm').confirmations).toBeGreaterThan(0);
  });

  it('混合动作：各走各的路径，顺序与 decisions 一致', () => {
    add('2026-10-27-p1', '确认项', { confidence: 0.55 });
    add('2026-10-27-p2', '归档项');
    add('2026-10-27-p3', '冷却项');
    add('2026-10-27-p4', '再确认', { confidence: 0.35 });

    const out = applyReviewDecisions(home, index, [
      { topic: '2026-10-27-p1', action: 'confirm' },
      { topic: '2026-10-27-p2', action: 'dismiss' },
      { topic: '2026-10-27-p3', action: 'stale' },
      { topic: '2026-10-27-p4', action: 'confirm' },
    ]);

    expect(out.map((o) => o.topic)).toEqual(['2026-10-27-p1', '2026-10-27-p2', '2026-10-27-p3', '2026-10-27-p4']);
    expect(out.map((o) => o.applied)).toEqual(['confirm', 'dismiss', 'stale', 'confirm']);
    expect(out.every((o) => o.status === 'ok')).toBe(true);
    expect(fmOf('2026-10-27-p1').confidence).toBe(0.9);
    expect(fmOf('2026-10-27-p4').confidence).toBe(0.9);
  });

  it('同批重复 id 只处理一次，第二次记 duplicate', () => {
    add('2026-10-27-q1', '结论', { confidence: 0.55 });

    const out = applyReviewDecisions(home, index, [
      { topic: '2026-10-27-q1', action: 'confirm' },
      { topic: '2026-10-27-q1', action: 'confirm' },
    ]);

    expect(out[0].status).toBe('ok');
    expect(out[1].status).toBe('skipped');
    expect(out[1].reason).toContain('duplicate');
    expect(fmOf('2026-10-27-q1').confirmations).toBe(1);
  });

  it('空数组 → 返回空数组', () => {
    expect(applyReviewDecisions(home, index, [])).toEqual([]);
  });
});

describe('applyReviewDecisions: 热层重建', () => {
  it('refreshIndex 默认开启：确认后高置信条目排在 MEMORY-INDEX 最前', () => {
    add('2026-10-27-r1', '甲结论');
    add('2026-10-27-r2', '乙结论');
    generateMemoryIndex(home, index);

    applyReviewDecisions(home, index, [{ topic: '2026-10-27-r2', action: 'confirm' }]);

    const text = readFileSync(files.memoryIndex(home), 'utf8');
    expect(text.indexOf('2026-10-27-r2')).toBeLessThan(text.indexOf('2026-10-27-r1'));
  });

  it('refreshIndex:false → MEMORY-INDEX 完全不动（写入成功但不刷派生视图）', () => {
    add('2026-10-27-s1', '结论', { confidence: 0.55 });
    generateMemoryIndex(home, index);
    const before = readFileSync(files.memoryIndex(home), 'utf8');

    applyReviewDecisions(home, index, [{ topic: '2026-10-27-s1', action: 'confirm' }], {
      refreshIndex: false,
    });

    expect(readFileSync(files.memoryIndex(home), 'utf8')).toBe(before);
    expect(fmOf('2026-10-27-s1').confidence).toBe(0.9);
  });
});
