// S2：两个派生视图只有一个刷新入口，且体检比的是集合不是时间戳。
//
// 要守的三件事：
//   1. `refreshViews` 一次刷两半（热层 + 待办清单），调用方不再各自记两条调用顺序。
//   2. `redact` 删掉文档后，被它引用的会话必须立刻回到待办——只刷热层的旧实现做不到。
//   3. `viewDrift` 用「文档引用的会话 vs 磁盘上的会话」做体检；mtime 比较会漏掉
//      「删掉一份较旧的文档」这种情况。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { OmemIndex } from '../../src/core/index.js';
import { commitEntry } from '../../src/core/commit.js';
import { defaultConfig } from '../../src/core/config.js';
import { files } from '../../src/core/paths.js';
import { prepareDialogue, updateSessionApiState, writeSessionFile } from '../../src/collect/session-store.js';
import type { SessionDigest } from '../../src/collect/types.js';
import { refreshViews, viewDrift } from '../../src/process/guide.js';
import { cmdRedact } from '../../src/commands/redact.js';
import { prepareToolCall } from '../../src/mcp/server.js';
import { makeHome, cleanupHome } from './helpers.js';

let home: string;
let index: OmemIndex;
const config = defaultConfig();

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
});
afterEach(() => {
  index.close();
  cleanupHome(home);
});

/** 写一份真实会话文件（索引会从磁盘读它，和 CLI 走同一条路）。 */
function seed(id: string, project: string, text: string): { path: string; hash: string } {
  const digest: SessionDigest = {
    session_id: id,
    agent: 'cursor',
    project_fp: project,
    started_ts: '2026-10-20T08:00:00.000Z',
    ended_ts: '2026-10-20T08:05:00.000Z',
    messages: [{
      session_id: id,
      agent: 'cursor',
      ts: '2026-10-20T08:00:00.000Z',
      project_fp: project,
      role: 'user',
      content: text,
      msg_uuid: `${id}#0`,
    }],
  };
  const { body, hash } = prepareDialogue(digest);
  const { path } = writeSessionFile(home, digest, body, hash);
  return { path, hash };
}

function processText(): string {
  return readFileSync(files.processGuide(home), 'utf8');
}

function withHome<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.OMEM_HOME;
  process.env.OMEM_HOME = home;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.OMEM_HOME;
    else process.env.OMEM_HOME = prev;
  });
}

describe('S2: refreshViews 是唯一入口', () => {
  it('一次调用同时写热层与待办清单', () => {
    seed('s1', 'proj-a', '第一条会话内容');
    refreshViews(home, index, config);

    expect(existsSync(files.memoryIndex(home))).toBe(true);
    expect(processText()).toContain('s1');
  });

  it('redact 删掉文档后，被释放的会话回到待办（不是只刷热层）', async () => {
    seed('s2', 'proj-a', '第二条会话内容');
    commitEntry(home, config, index, {
      topic: 'release-doc',
      content: '这条结论引用了 s2',
      type: 'fact',
      domain: 'coding',
      tags: [],
      source: 'llm',
      confidence: 0.55,
      session_id: 's2',
    });
    expect(processText()).not.toContain('s2');

    const code = await withHome(() => cmdRedact({ _: [], flags: { topic: 'release-doc', yes: true } }));
    expect(code).toBe(0);
    expect(processText()).toContain('s2');
  });
});

describe('S2: MCP 对账', () => {
  it('外部删掉文档后，待办清单把会话放回来', () => {
    seed('s5', 'proj-a', '第五条会话内容');
    const doc = commitEntry(home, config, index, {
      topic: 'external-deleted',
      content: '这条结论引用了 s5',
      type: 'fact',
      domain: 'coding',
      tags: [],
      source: 'llm',
      confidence: 0.55,
      session_id: 's5',
    });
    expect(processText()).not.toContain('s5');

    // 模拟外部改动（Obsidian / 手删）：索引还不知道，下一条工具调用会对账发现。
    rmSync(doc.path!, { force: true });
    prepareToolCall(home, index, config);

    expect(processText()).toContain('s5');
    expect(readFileSync(files.memoryIndex(home), 'utf8')).not.toContain('external-deleted');
  });
});

describe('S2: viewDrift 体检（集合比较，不看 mtime）', () => {
  it('文档引用了磁盘上不存在的会话 → dangling', () => {
    commitEntry(home, config, index, {
      topic: 'ghost-doc',
      content: '引用了一个从未采集过的会话',
      type: 'fact',
      domain: 'coding',
      tags: [],
      source: 'llm',
      confidence: 0.55,
      session_id: 'ghost-1',
    });

    expect(viewDrift(home, index).dangling).toContain('ghost-1');
  });

  it('队列判完成但没有文档引用 → unaccounted', () => {
    const { path, hash } = seed('s3', 'proj-a', '第三条会话内容');
    updateSessionApiState(path, `ok:v2:${hash}`);

    // 新索引从磁盘读 api_state（CLI 每次都是新索引）
    const fresh = new OmemIndex(home);
    try {
      expect(viewDrift(home, fresh).unaccounted).toContain('s3');
    } finally {
      fresh.close();
    }
  });

  it('两边都闭合时两项都为空', () => {
    seed('s4', 'proj-a', '第四条会话内容');
    commitEntry(home, config, index, {
      topic: 'clean-doc',
      content: '这条结论引用了 s4',
      type: 'fact',
      domain: 'coding',
      tags: [],
      source: 'llm',
      confidence: 0.55,
      session_id: 's4',
    });

    const drift = viewDrift(home, index);
    expect(drift.dangling).toEqual([]);
    expect(drift.unaccounted).toEqual([]);
  });
});
