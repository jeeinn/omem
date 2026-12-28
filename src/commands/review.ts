// omem review：主动纠正入口（过目 / 归档 / 冷却 / gc）+ 按 topic 打开正文。
// 写入即生效——不再维护默认待办队列，也不再提供 review --ui（见 docs/omem-写入即生效-去掉审核待办.md）。
import { openCtx } from '../core/ctx.js';
import { findTopicIndexed, moveToArchive, updateTopic } from '../core/store.js';
import { applyReviewDecisions, formatStaleness, gcScan } from '../core/lifecycle.js';
import { deriveTitle } from '../core/entry.js';
import { truncate } from '../core/util.js';
import { serializeEntry } from '../core/entry.js';
import { UsageError } from '../core/util.js';
import { flagBool, flagList, flagNum, flagStr } from '../cli-args.js';
import type { ParsedArgs } from '../cli-args.js';

const REMOVED_QUEUE_FLAGS = ['all', 'pending', 'source', 'topic', 'ui', 'no-open', 'port', 'timeout'] as const;

function rejectRemovedQueueFlags(args: ParsedArgs): void {
  const hit = REMOVED_QUEUE_FLAGS.filter((name) => {
    if (name === 'no-open') return flagBool(args.flags, 'no-open');
    return args.flags[name] !== undefined;
  });
  if (hit.length === 0) return;
  const flags = hit.map((n) => `--${n}`).join(', ');
  throw new UsageError(
    `${flags} removed: write-is-live — there is no review inbox. `
      + 'Use omem review --confirm / --dismiss / --stale / --gc, or omem review <topic>. '
      + 'Anomalies stay with omem doctor / omem verify.',
  );
}

export async function cmdReview(args: ParsedArgs): Promise<number> {
  const ctx = openCtx();
  const { home, config, index } = ctx;
  try {
    return await reviewBody(args, home, config, index);
  } finally {
    index.close();
  }
}

async function reviewBody(
  args: ParsedArgs,
  home: string,
  config: ReturnType<typeof openCtx>['config'],
  index: ReturnType<typeof openCtx>['index'],
): Promise<number> {
  rejectRemovedQueueFlags(args);

  const confirmTopics = flagList(args.flags, 'confirm');
  const dismissTopic = flagStr(args.flags, 'dismiss');
  const staleTopic = flagStr(args.flags, 'stale');
  if (flagStr(args.flags, 'supersedes')) {
    throw new UsageError('--supersedes has been removed: writing to a topic overwrites its document (git keeps the history).');
  }

  // D8：冷却扫描并入 review（原 omem gc）。它是「人工动作」的一种，
  // 独立成命令只会让命令面板里多一条一年用一次的入口。
  if (flagBool(args.flags, 'gc')) {
    const days = flagNum(args.flags, 'days') ?? config.process.stale_after_days;
    if (!Number.isFinite(days) || days <= 0) throw new UsageError('--days must be a positive number');
    const { marked, total } = gcScan(home, index, { staleAfterDays: days, apply: true });
    console.log(
      `Scanned ${total} active documents (threshold: ${days} days unconfirmed): marked ${marked.length} stale (marked only, nothing deleted)`,
    );
    for (const l of marked) {
      console.log(`- \`${l.entry.fm.topic}\` ${truncate(deriveTitle(l.entry.body), 50)} ${formatStaleness(l.entry.fm)}`);
    }
    if (marked.length > 0) {
      console.log(
        '\nStale documents are down-weighted in search. Reviewing does not change status; '
          + 'writing to a cooled topic requires an explicit reactivate (omem add --reactivate / save_memory reactivate:true).',
      );
    }
    return 0;
  }

  if (confirmTopics.length > 0) {
    // 终端里敲 --confirm 是显式动作。没有「展开详情」的概念，所以不降级为 assent，
    // 保持 confidence=0.9 的既有语义。
    const outcomes = applyReviewDecisions(
      home,
      index,
      confirmTopics.map((topic) => ({ topic, action: 'confirm' as const })),
      { requireReadForReview: false },
    );
    const ok = outcomes.filter((o) => o.status === 'ok');
    const failed = outcomes.filter((o) => o.status !== 'ok');
    if (ok.length === 0) {
      throw new UsageError(`Topic not found: ${failed.map((f) => f.topic).join(', ')}`);
    }
    for (const o of ok) {
      const loc = findTopicIndexed(home, index, o.topic, { includeArchived: true });
      console.log(`Reviewed: ${o.topic} (confidence ${o.confidence?.toFixed(2) ?? '?'}, confirmations=${loc?.entry.fm.confirmations ?? '?'})`);
    }
    if (confirmTopics.length > 1) {
      console.log(`Confirmed ${ok.length} of ${confirmTopics.length} entries.`);
    }
    for (const f of failed) {
      console.log(`Skipped: ${f.topic} — ${f.reason ?? f.status}`);
    }
    return 0;
  }
  if (dismissTopic) {
    const loc = moveToArchive(home, dismissTopic);
    if (!loc) throw new UsageError(`Topic not found: ${dismissTopic}`);
    index.upsert(loc.entry, loc.path, serializeEntry(loc.entry));
    console.log(`Archived (reversible; still searchable with --all under archive/): ${dismissTopic}`);
    return 0;
  }
  if (staleTopic) {
    const loc = updateTopic(home, staleTopic, (fm) => {
      fm.status = 'stale';
    });
    if (!loc) throw new UsageError(`Topic not found: ${staleTopic}`);
    index.upsert(loc.entry, loc.path, serializeEntry(loc.entry));
    console.log(`Manually cooled down: ${staleTopic}`);
    return 0;
  }

  const openTopic = args._[0]?.trim();
  if (openTopic) return showEntry(home, index, openTopic);

  console.log('Write-is-live: memories are searchable without a review inbox.');
  console.log('Correct mistakes deliberately:');
  console.log('  omem review <topic>              open one document');
  console.log('  omem review --confirm <topic>    mark as human-reviewed (confidence 0.9)');
  console.log('  omem review --dismiss <topic>    archive (reversible)');
  console.log('  omem review --stale <topic>      cool down (search weight ×0.5)');
  console.log('  omem review --gc [--days N]      mark long-unconfirmed documents stale');
  console.log('Anomalies: omem doctor / omem verify (report only).');
  return 0;
}

function showEntry(home: string, index: ReturnType<typeof openCtx>['index'], topic: string): number {
  const loc = findTopicIndexed(home, index, topic, { includeArchived: true });
  if (!loc) throw new UsageError(`Topic not found: ${topic}`);
  const fm = loc.entry.fm;
  console.log(`File: ${loc.path}`);
  console.log(`confidence ${fm.confidence.toFixed(2)} · ${fm.source} · ${fm.type} · topic ${fm.topic} ${formatStaleness(fm)}`);
  console.log('');
  console.log(loc.entry.body.trimEnd());
  console.log('');
  console.log('Next');
  console.log(`  omem review --confirm ${fm.topic}`);
  console.log(`  omem review --dismiss ${fm.topic}`);
  console.log(`  omem review --stale ${fm.topic}`);
  return 0;
}
