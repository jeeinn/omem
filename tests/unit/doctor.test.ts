// omem doctor：只读体检，且不能因为可选来源缺失就失败。
//
// 回归的是真实排查路径：装机失败时用户只拿到一句启动报错，
// 真实原因分散在 Node 版本、原生绑定、config、git、采集器根目录五处。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { cmdDoctor, compareVersion, parseNodeFloor } from '../../src/commands/doctor.js';
import { saveConfig, defaultConfig } from '../../src/core/config.js';
import { OmemIndex } from '../../src/core/index.js';
import { commitEntry } from '../../src/core/commit.js';
import { makeHome, cleanupHome, isolateAllCollectors } from './helpers.js';

let home: string;
let logs: string[];
const orig = console.log;

beforeEach(() => {
  home = makeHome();
  logs = [];
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  process.env.OMEM_HOME = home;
  const config = defaultConfig();
  // 采集器根全部指向不存在的目录：doctor 只做 existsSync，绝不读真实会话目录。
  isolateAllCollectors(config, join(home, 'absent-collector-roots'));
  saveConfig(home, config);
});
afterEach(() => {
  console.log = orig;
  delete process.env.OMEM_HOME;
  cleanupHome(home);
});

describe('omem doctor', () => {
  it('parses the engines floor and compares versions without guessing', () => {
    expect(parseNodeFloor('>=22.5.0')).toEqual([22, 5, 0]);
    expect(parseNodeFloor('nonsense')).toBeNull();
    expect(compareVersion([22, 5, 0], [22, 20, 0])).toBeLessThan(0);
    expect(compareVersion([22, 20, 0], [22, 5, 0])).toBeGreaterThan(0);
    expect(compareVersion([22, 5, 0], [22, 5, 0])).toBe(0);
  });

  it('reports store, counts, zstd and every collector without failing', async () => {
    const code = await cmdDoctor({ _: [], flags: {} });
    const text = logs.join('\n');
    expect(code).toBe(0);
    expect(text).toContain('omem ');
    expect(text).toContain('Node');
    expect(text).toContain('Store');
    expect(text).toContain('Documents');
    expect(text).toContain('zstd');
    // 九个采集器各有一行，且缺失只算 warn。
    for (const id of ['claude-code', 'workbuddy', 'cursor', 'qwenwork', 'doubao', 'deepseek', 'qoder', 'catpaw', 'codebuddy']) {
      expect(text).toContain(id);
    }
    expect(text).toMatch(/warning\(s\)|All checks passed/);
    expect(code).toBe(0); // 缺可选来源不是错误
  });

  it('flags a document citing a session that is not on disk (S2 视图体检)', async () => {
    const idx = new OmemIndex(home);
    try {
      commitEntry(home, defaultConfig(), idx, {
        topic: 'ghost-doc',
        content: '这条结论引用了一个从未采集过的会话',
        type: 'fact',
        domain: 'coding',
        tags: [],
        source: 'llm',
        confidence: 0.55,
        session_id: 'ghost-1',
      });
    } finally {
      idx.close();
    }

    await cmdDoctor({ _: [], flags: {} });
    const text = logs.join('\n');
    expect(text).toContain('dangling reference');
    expect(text).toContain('ghost-1');
  });

  it('flags a derived view that is ignored but still tracked', async () => {
    writeFileSync(join(home, 'PROCESS.md'), '# PROCESS\n');
    const git = (args: string[]) => execFileSync('git', args, { cwd: home, encoding: 'utf8', stdio: 'pipe' });
    git(['init', '-q']);
    git(['add', '-f', 'PROCESS.md']); // 历史遗留：忽略规则管不住已跟踪文件

    await cmdDoctor({ _: [], flags: {} });
    const text = logs.join('\n');
    expect(text).toContain('PROCESS.md is tracked but ignored');
    expect(text).toContain('git rm --cached PROCESS.md');
  });

  it('reports derived views as unversioned when the store is not a git repo', async () => {
    await cmdDoctor({ _: [], flags: {} });
    expect(logs.join('\n')).toContain('derived views are not versioned');
  });

  it('--strict still exits 0 when there is no error-level problem', async () => {
    const code = await cmdDoctor({ _: [], flags: { strict: true } });
    expect(code).toBe(0);
  });
});