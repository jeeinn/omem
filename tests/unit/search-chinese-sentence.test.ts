// 整句中文查询必须能命中。空格多词：一篇含全部词时不放宽；否则按命中词数回退。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { OmemIndex } from '../../src/core/index.js';
import { commitEntry } from '../../src/core/commit.js';
import { defaultConfig } from '../../src/core/config.js';
import { searchEntriesPage } from '../../src/core/search.js';
import { makeHome, cleanupHome } from './helpers.js';

let home: string;
let index: OmemIndex;

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
});
afterEach(() => {
  index.close();
  cleanupHome(home, { keep: false });
});

function write(topic: string, content: string): void {
  const r = commitEntry(home, defaultConfig(), index, {
    content,
    type: 'fact',
    topic,
    source: 'agent',
    confidence: 0.55,
  });
  expect(r.status).toBe('written');
  index.upsert(r.entry as never, r.path, readFileSync(r.path, 'utf8'));
}

describe('chinese sentence query', () => {
  it('a full-sentence question finds the document instead of returning nothing', () => {
    write('matea-overview', 'Matea 是一个 Gitea 工作流桥接项目，把 Agent 中枢接到 Gitea 上。');
    write('knee-rehab', '膝盖康复：静蹲隔天，加单腿硬拉。');

    const page = searchEntriesPage(index, { query: '我最近的工作都有哪些项目？', limit: 10 });
    expect(page.tokens).toEqual(['工作', '项目']);
    expect(page.rows.map((r) => r.topic)).toContain('matea-overview');
    expect(page.matched).toBeGreaterThan(0);
  });

  it('a document that contains every word stays a full match and excludes partials', () => {
    write('knee-health', '膝盖健康：静蹲隔天。');
    write('diet', '健康饮食，少盐。');

    const page = searchEntriesPage(index, { query: '膝盖 健康', limit: 10 });
    expect(page.tokens).toEqual(['膝盖', '健康']);
    expect(page.relaxed).toBeUndefined();
    expect(page.rows.map((r) => r.topic)).toEqual(['knee-health']);
  });

  it('an explicitly spaced query falls back to partial matches ranked by how many words hit', () => {
    write('rehab-coach', '康复教练建议每周三次训练。');
    write('knee-only', '只有静蹲。');
    write('both', '康复教练安排静蹲。');

    const split = searchEntriesPage(index, { query: '康复教练 静蹲', limit: 10 });
    expect(split.tokens).toEqual(['康复教练', '静蹲']);
    expect(split.relaxed).toBeUndefined();
    expect(split.rows.map((r) => r.topic)).toEqual(['both']);

    const page = searchEntriesPage(index, { query: '康复教练 静蹲 饮食', limit: 10 });
    expect(page.relaxed).toBe(true);
    expect(page.rows[0].topic).toBe('both');
    expect(page.rows.map((r) => r.topic).sort()).toEqual(['both', 'knee-only', 'rehab-coach']);
  });

  it('relaxation only applies to auto-split queries and is reported', () => {
    // 两个文档各只含一个关键词：严格 AND 必然 0 命中，退回 OR 才有结果。
    write('work-log', '本周工作：把 matea 的桥接包接进中枢。');
    write('project-list', '在做的项目清单：omem、matea、终端浏览器。');

    const page = searchEntriesPage(index, { query: '我最近的工作都有哪些项目？', limit: 10 });
    expect(page.tokens).toEqual(['工作', '项目']);
    expect(page.relaxed).toBe(true);
    expect(page.matched).toBe(2);
  });

  it('an unmatched sentence reports the tokens it actually searched for', () => {
    const page = searchEntriesPage(index, { query: '我最近的工作都有哪些项目？', limit: 10 });
    expect(page.matched).toBe(0);
    expect(page.tokens).toEqual(['工作', '项目']);
    expect(page.relaxed).toBeUndefined();
  });
});