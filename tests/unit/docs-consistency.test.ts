// 文档与实现的一致性守护。
//
// 为什么需要：2026-10-26 的审计发现，c8da44b 引入了第一个原生运行时依赖
// （@toondepauw/node-zstd，DeepSeek 会话需要解压），但 AGENTS.md 里
// 「The only runtime dependency is @modelcontextprotocol/sdk」那句原封不动——
// 文档说的和代码做的不一致，而 AGENTS.md 是下一个改代码的人（人或 Agent）读的依据。
// 同样地，采集器从 3 个加到 8 个，ARCHITECTURE.md 还写着「只读扫描 Claude Code、
// WorkBuddy、Cursor」。
//
// 这些断言把文档钉在实现上：改了 package.json 的依赖、或增删采集器，
// 对应文档没跟着改就会红。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COLLECTOR_IDS } from '../../src/collect/registry.js';

const ROOT = process.cwd();
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const PKG = JSON.parse(read('package.json')) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const AGENTS = read('AGENTS.md');
const ARCH = read('ARCHITECTURE.md');
const README = read('README.md');
const MANUAL = read('docs/手动测试指南.md');

describe('docs: runtime dependencies are stated accurately', () => {
  const runtimeDeps = Object.keys(PKG.dependencies ?? {});

  it('AGENTS.md names every runtime dependency', () => {
    for (const dep of runtimeDeps) {
      expect(AGENTS, `AGENTS.md must mention the runtime dependency ${dep}`).toContain(dep);
    }
  });

  it('AGENTS.md does not claim there is only one runtime dependency', () => {
    // 旧文本：「The only runtime dependency is @modelcontextprotocol/sdk」
    expect(AGENTS).not.toMatch(/only runtime dependency/i);
  });

  it('README explains the native dependency and its prebuilt availability', () => {
    expect(README).toContain('@toondepauw/node-zstd');
    expect(README).toContain('预编译');
  });

  it('ARCHITECTURE.md explains why a native dependency exists', () => {
    expect(ARCH).toContain('@toondepauw/node-zstd');
    expect(ARCH).toContain('zstd');
  });

  it('no native module other than the declared ones is pulled in at runtime', () => {
    // node:sqlite 是内建的，不进 dependencies。SQLite 类原生包（如 better-sqlite3）
    // 不允许出现在运行时依赖里。
    expect(runtimeDeps).not.toContain('better-sqlite3');
    for (const dep of runtimeDeps) {
      if (dep === '@toondepauw/node-zstd') continue;
      expect(dep, `${dep} must not be a native module`).not.toMatch(/sqlite|zstd|sharp|canvas/);
    }
  });
});

describe('docs: the collector list matches the registry', () => {
  it('ARCHITECTURE.md lists every collector', () => {
    for (const id of COLLECTOR_IDS) {
      expect(ARCH, `ARCHITECTURE.md must list the collector ${id}`).toContain(`\`${id}\``);
    }
  });

  it('README lists every collector in its support table', () => {
    for (const id of COLLECTOR_IDS) {
      expect(README, `README.md must list the collector ${id}`).toContain(`\`${id}\``);
    }
  });

  it('the manual test guide lists every collector isolation env var', () => {
    for (const id of COLLECTOR_IDS) {
      // env 名形如 OMEM_CATPAW_PROJECTS；用 id 推出的形式做粗校验，
      // 精确清单由 collector-isolation.test.ts 负责。
      const guess = `OMEM_${id.toUpperCase().replace(/-/g, '_')}_PROJECTS`;
      if (id === 'claude-code') continue; // OMEM_CLAUDE_PROJECTS 是历史名
      expect(MANUAL, `the manual guide must mention ${guess}`).toContain(guess);
    }
  });

  it('the manual test guide does not tell users to run the removed `omem run`', () => {
    // c1c9df8 把采集命令改名为 omem sync，omem run 已删除。
    // 匹配的是「把 omem run 当命令用」的写法；「omem run 已删除」这类迁移说明不算。
    expect(MANUAL).not.toMatch(/omem(\.js)?\s+run\s/);
  });

  it('README does not tell users to run the removed `omem run`', () => {
    expect(README).not.toMatch(/omem run\s+--/);
    expect(README).not.toMatch(/^\s*omem run\b/m);
  });
});

describe('docs: the quick start is a zero-model five-minute hit path', () => {
  // F-03：冷启动最常见的断点是「sync 完不知道为什么搜不到」。
  // 快速开始必须把「记下来 → 搜得到」放在首屏，且不能把 review --ui 塞进
  // 命中路径（冷启动时 PROCESS 队列为空，无处可审）。
  const quickStart = README.slice(
    README.indexOf('## 快速开始'),
    README.indexOf('## 采集器支持列表'),
  );
  const firstBlock = quickStart.match(/```bash\r?\n([\s\S]*?)```/)?.[1] ?? '';

  it('puts init → install → sync → search in the first command block', () => {
    const commands = firstBlock
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('omem '))
      .map((l) => l.split(/\s+/)[1]);
    expect(commands).toEqual(['init', 'install', 'sync', 'add', 'search']);
  });

  it('does not advertise review --ui as a live entry point', () => {
    expect(firstBlock).not.toContain('review --ui');
    expect(quickStart).not.toMatch(/omem review --ui/);
    expect(README).not.toMatch(/^\| `omem review --ui`/m);
    expect(README).not.toContain('## 图形化审阅');
  });

  it('states that sync alone does not produce living documents', () => {
    expect(quickStart).toMatch(/sync[^。]*不会自动产出结论/);
    expect(quickStart).toContain('omem add');
  });
});

describe('docs: v0.3 lifecycle, commit and delete semantics match the code', () => {
  it('ARCHITECTURE no longer claims writes are not committed', () => {
    // 2026-11-05 审计：只有 ARCHITECTURE 一侧过时，源码与 README 一直都是 auto_commit="session"。
    expect(ARCH).not.toContain('写入不自动 commit');
    expect(ARCH).toContain('auto_commit');
    expect(README).toContain('auto_commit');
  });

  it('ARCHITECTURE no longer claims review --confirm restores a stale entry', () => {
    // lifecycle.ts 对非 active 的 confirm/assent 直接 skip；状态图曾画了不存在的迁移。
    expect(ARCH).not.toContain('stale --> active: review --confirm');
    expect(ARCH).toContain('不改变 `status`');
    expect(README).toContain('不改变 status');
  });

  it('both docs state that redact previews by default', () => {
    expect(README).toContain('--yes');
    expect(ARCH).toContain('--yes');
    expect(read('src/commands/redact.ts')).toContain('DELETION_SCOPE');
  });

  it('both docs explain explicit reactivation (D4)', () => {
    expect(README).toContain('reactivate');
    expect(ARCH).toContain('reactivate');
    expect(README).toContain('needs-reactivation');
    expect(ARCH).toContain('needs-reactivation');
  });

  it('shipped plans live in docs/archive and are not the work plan', () => {
    expect(read('docs/archive/omem-v0.3-implementation-plan.md')).toContain('D4');
    expect(read('docs/archive/omem-v0.3-implementation-plan.md')).toContain('已归档');
    expect(ARCH).toContain('docs/archive/omem-v0.3-implementation-plan.md');
    expect(read('docs/archive/omem-0.3.md')).toContain('非现行实施方案');
  });

  it('docs/README.md separates Current from Archive and points at living truth', () => {
    const index = read('docs/README.md');
    expect(index).toContain('## Current（现行）');
    expect(index).toContain('## Archive（背景 only）');
    expect(index).toContain('omem-v0.3-implementation-plan.md');
    expect(index).toContain('omem-process-command-plan.md');
    expect(index).toContain('omem-重构方案-路B.md');
    expect(read('docs/archive/README.md')).toContain('omem-v0.3-implementation-plan.md');
    expect(read('docs/archive/README.md')).toContain('omem-process-command-plan.md');
    expect(read('docs/archive/README.md')).toContain('omem-重构方案-路B.md');
    expect(index).not.toContain('S6 推迟');
    expect(README).toContain('docs/README.md');
    expect(README).toContain('evidence_current');
    expect(AGENTS).toContain('evidence_current');
    expect(AGENTS).toContain('docs/README.md');
  });

  it('historical review docs live under docs/archive/', () => {
    expect(read('docs/archive/README.md')).toContain('omem-0.3.md');
    expect(read('docs/archive/omem-0.3.md')).toContain('已归档');
    // Root docs/ must not still host the superseded one-shot reviews.
    const rootListing = read('docs/README.md');
    expect(rootListing).toContain('archive/');
  });
});
