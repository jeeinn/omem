// LongMemEval (cleaned) offline retrieval probe — session Recall@k only.
// Data: stratified subset of longmemeval_s_cleaned.json (see tests/eval/longmemeval/subset_meta.json).
// Does NOT call paid APIs or LLM judges; not an official LongMemEval leaderboard score.
import { describe, it, expect } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OmemIndex } from '../../src/core/index.js';
import { writeEntry } from '../../src/core/store.js';
import { newFrontmatter, normalizeTopic } from '../../src/core/entry.js';
import { searchEntriesPage } from '../../src/core/search.js';
import { makeHome, cleanupHome } from './helpers.js';

interface Turn {
  role: string;
  content: string;
  has_answer?: boolean;
}

interface Instance {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
  haystack_session_ids: string[];
  haystack_sessions: Turn[][];
  answer_session_ids: string[];
}

const ROOT = join(process.cwd(), 'tests', 'eval', 'longmemeval');
const META = JSON.parse(readFileSync(join(ROOT, 'subset_meta.json'), 'utf8'));
const INSTANCES: Instance[] = JSON.parse(
  gunzipSync(readFileSync(join(ROOT, 'longmemeval_s_subset.json.gz'))).toString('utf8'),
);

const K = META.metric.k as number;
const PASS = META.metric.pass_threshold_non_abstention as number;

function sessionBody(turns: Turn[]): string {
  return turns
    .map((t) => `## ${t.role}\n${t.content}`)
    .join('\n\n')
    .slice(0, 120_000);
}

function ingestHaystack(home: string, index: OmemIndex, inst: Instance): Map<string, string> {
  /** original session_id → normalized topic */
  const topics = new Map<string, string>();
  for (let i = 0; i < inst.haystack_session_ids.length; i++) {
    const sid = inst.haystack_session_ids[i];
    const topic = normalizeTopic(sid);
    if (!topic) continue;
    topics.set(sid, topic);
    const body = sessionBody(inst.haystack_sessions[i] ?? []);
    if (!body.trim()) continue;
    const e = {
      fm: newFrontmatter({
        topic,
        type: 'experience',
        domain: 'general',
        confidence: 0.55,
        source: 'agent',
      }),
      body,
    };
    const { path, content } = writeEntry(home, e);
    index.upsert(e, path, content);
  }
  return topics;
}

describe('LongMemEval cleaned — omem session retrieval (offline subset)', () => {
  it('loads a documented stratified subset of the public cleaned release', () => {
    expect(META.kind).toBe('longmemeval-retrieval-subset');
    expect(META.source).toContain('longmemeval-cleaned');
    expect(META.arxiv).toBe('2410.10813');
    expect(META.metric.not_official).toMatch(/Does NOT run LongMemEval LLM/i);
    expect(INSTANCES.length).toBe(META.sampling.total);
    expect(INSTANCES.length).toBeGreaterThanOrEqual(20);
  });

  it(`session Recall@${K} on non-abstention items meets the documented local threshold (not official score)`, () => {
    const nonAbs = INSTANCES.filter((x) => !x.question_id.endsWith('_abs'));
    expect(nonAbs.length).toBeGreaterThanOrEqual(15);

    let hits = 0;
    const byType: Record<string, { n: number; hit: number }> = {};
    const misses: string[] = [];

    for (const inst of nonAbs) {
      const home = makeHome();
      const index = new OmemIndex(home);
      try {
        const topics = ingestHaystack(home, index, inst);
        const gold = new Set(
          inst.answer_session_ids.map((s) => topics.get(s) ?? normalizeTopic(s)).filter(Boolean) as string[],
        );
        expect(gold.size).toBeGreaterThan(0);

        const page = searchEntriesPage(index, { query: inst.question, limit: K, staleWeight: 0.5 });
        const got = page.rows.map((r) => r.topic);
        const ok = got.some((t) => gold.has(t));
        const bucket = byType[inst.question_type] ?? (byType[inst.question_type] = { n: 0, hit: 0 });
        bucket.n++;
        if (ok) {
          hits++;
          bucket.hit++;
        } else {
          misses.push(`${inst.question_id} (${inst.question_type}) q=${inst.question.slice(0, 60)}`);
        }
      } finally {
        index.close();
        cleanupHome(home);
      }
    }

    const recall = hits / nonAbs.length;
    // Surface per-type numbers in the assertion message for the PR report.
    const breakdown = Object.entries(byType)
      .map(([t, v]) => `${t}:${v.hit}/${v.n}`)
      .join(' ');
    expect(
      recall,
      `session Recall@${K}=${recall.toFixed(3)} (hits ${hits}/${nonAbs.length}); ${breakdown}; misses: ${misses.slice(0, 5).join(' | ')}`,
    ).toBeGreaterThanOrEqual(PASS);
  });

  it('abstention items are diagnostic only: related sessions may still retrieve (no LLM judge)', () => {
    const abs = INSTANCES.filter((x) => x.question_id.endsWith('_abs'));
    expect(abs.length).toBeGreaterThanOrEqual(3);
    let relatedInTopk = 0;
    for (const inst of abs) {
      const home = makeHome();
      const index = new OmemIndex(home);
      try {
        const topics = ingestHaystack(home, index, inst);
        const related = new Set(
          inst.answer_session_ids.map((s) => topics.get(s) ?? normalizeTopic(s)).filter(Boolean) as string[],
        );
        const page = searchEntriesPage(index, { query: inst.question, limit: K, staleWeight: 0.5 });
        if (page.rows.some((r) => related.has(r.topic))) relatedInTopk++;
      } finally {
        index.close();
        cleanupHome(home);
      }
    }
    // Documented: abstention in LongMemEval is answer-level; retrieval can surface related needles.
    expect(relatedInTopk).toBeGreaterThanOrEqual(0);
    expect(META.metric.definition).toMatch(/Abstention: diagnostic/i);
  });
});
