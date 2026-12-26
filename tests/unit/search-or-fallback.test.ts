// OR 回退虚词过滤：多词严格 AND 落空后，英文虚词不得单独召回弱相关记忆。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { OmemIndex } from '../../src/core/index.js';
import { writeEntry } from '../../src/core/store.js';
import { newFrontmatter } from '../../src/core/entry.js';
import { searchEntriesPage } from '../../src/core/search.js';
import { makeHome, cleanupHome } from './helpers.js';

let home: string;
let index: OmemIndex;

function write(topic: string, body: string, domain = 'coding') {
  const e = { fm: newFrontmatter({ topic, type: 'fact' as const, domain, confidence: 0.9 }), body };
  const { path, content } = writeEntry(home, e);
  index.upsert(e, path, content);
}

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
});
afterEach(() => {
  index.close();
  cleanupHome(home);
});

describe('OR fallback: English function-word leak', () => {
  it('abstains when never+ORM have no active home and use alone would have leaked', () => {
    write('pref-editor', 'Editor preference: always use VS Code for TypeScript review');
    const page = searchEntriesPage(index, { query: 'never use ORM', limit: 10 });
    expect(page.rows.map((r) => r.topic)).toEqual([]);
    expect(page.relaxed).toBeUndefined();
    expect(page.matched).toBe(0);
  });

  it('still relaxes on distinctive English content words', () => {
    write('deploy-a', 'Blue-green deploy keeps the idle color warm');
    write('coach-b', 'Rehab coach schedules Friday check-ins');
    const page = searchEntriesPage(index, { query: 'deploy coach', limit: 10 });
    expect(page.relaxed).toBe(true);
    expect(page.rows.map((r) => r.topic).sort()).toEqual(['coach-b', 'deploy-a']);
  });

  it('Chinese multi-token OR fallback stays unchanged', () => {
    write('work-log', '本周工作：把 matea 的桥接包接进中枢。');
    write('project-list', '在做的项目清单：omem、matea、终端浏览器。');
    const page = searchEntriesPage(index, { query: '工作 项目', limit: 10 });
    expect(page.relaxed).toBe(true);
    expect(page.matched).toBe(2);
  });
});
