// omem review：写入即生效——无默认待办队列；保留 confirm / dismiss / stale / 单 topic 打开。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { OmemIndex } from '../../src/core/index.js';
import { commitEntry } from '../../src/core/commit.js';
import { defaultConfig } from '../../src/core/config.js';
import { findByTopic } from '../../src/core/store.js';
import { makeHome, cleanupHome } from './helpers.js';
import { cmdReview } from '../../src/commands/review.js';
import { UsageError } from '../../src/core/util.js';

let home: string;
let index: OmemIndex;
let logs: string[];
const orig = console.log;

beforeEach(() => {
  home = makeHome();
  index = new OmemIndex(home);
  logs = [];
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  process.env.OMEM_HOME = home;
});
afterEach(() => {
  console.log = orig;
  delete process.env.OMEM_HOME;
  index.close();
  cleanupHome(home);
});

let seq = 0;

function add(content: string, over: { confidence?: number; source?: 'llm' | 'agent' | 'manual'; topic?: string; tags?: string[] } = {}) {
  const r = commitEntry(home, defaultConfig(), index, {
    content,
    type: 'fact',
    source: over.source ?? 'agent',
    confidence: over.confidence ?? 0.55,
    topic: over.topic ?? `auto-topic-${++seq}`,
    tags: over.tags,
  }, { refreshIndex: false });
  return r.topic!;
}

describe('omem review without inbox', () => {
  it('bare review prints correction hints, not a Pending queue', async () => {
    for (let i = 0; i < 5; i++) add(`recent conclusion number ${i} about pools`);
    add('old ungrounded note', { confidence: 0.35, tags: ['ungrounded'] });

    const code = await cmdReview({ _: [], flags: {} });
    const text = logs.join('\n');
    expect(code).toBe(0);
    expect(text).toContain('Write-is-live');
    expect(text).toContain('omem review --confirm');
    expect(text).toContain('omem review --dismiss');
    expect(text).toContain('omem review --stale');
    expect(text).toContain('omem review --gc');
    expect(text).toContain('omem doctor');
    expect(text).not.toMatch(/Pending \d+/);
    expect(text).not.toContain('Queue is empty');
  });

  it('omem review <topic> prints the file and correction next steps', async () => {
    const id = add('the full body of this living document stays on disk');
    const code = await cmdReview({ _: [id], flags: {} });
    const text = logs.join('\n');
    expect(code).toBe(0);
    expect(text).toContain('File:');
    expect(text).toContain('the full body of this living document stays on disk');
    expect(text).toContain(`omem review --confirm ${id}`);
    expect(text).toContain(`omem review --dismiss ${id}`);
    expect(text).toContain(`omem review --stale ${id}`);
  });

  it('rejects removed queue / --ui flags', async () => {
    await expect(cmdReview({ _: [], flags: { ui: true } })).rejects.toBeInstanceOf(UsageError);
    await expect(cmdReview({ _: [], flags: { pending: true } })).rejects.toBeInstanceOf(UsageError);
    await expect(cmdReview({ _: [], flags: { all: true } })).rejects.toBeInstanceOf(UsageError);
    await expect(cmdReview({ _: [], flags: { source: 'llm' } })).rejects.toBeInstanceOf(UsageError);
  });

  it('--confirm still raises confidence to 0.9 without forging other rows', async () => {
    const target = add('note a human actually opened', { confidence: 0.55, topic: 'human-reviewed' });
    const other = add('untouched note stays unreviewed', { confidence: 0.35, tags: ['ungrounded'], topic: 'still-open' });

    const code = await cmdReview({ _: [], flags: { confirm: target } });
    expect(code).toBe(0);
    expect(logs.join('\n')).toContain('Reviewed: human-reviewed');
    expect(findByTopic(home, target)!.entry.fm.confidence).toBe(0.9);
    expect(findByTopic(home, target)!.entry.fm.confirmations).toBe(1);
    expect(findByTopic(home, other)!.entry.fm.confidence).toBe(0.35);
    expect(findByTopic(home, other)!.entry.fm.confirmations).toBe(0);
  });
});
