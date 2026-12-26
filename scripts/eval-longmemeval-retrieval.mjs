#!/usr/bin/env node
// Offline LongMemEval cleaned subset → omem session Recall@k.
// Zero paid APIs / LLM judges. Not an official LongMemEval score.
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OmemIndex } from '../dist/core/index.js';
import { writeEntry } from '../dist/core/store.js';
import { newFrontmatter, normalizeTopic } from '../dist/core/entry.js';
import { searchEntriesPage } from '../dist/core/search.js';
import { ensureHome } from '../dist/core/paths.js';
import { defaultConfig, saveConfig } from '../dist/core/config.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, 'tests', 'eval', 'longmemeval');
const META = JSON.parse(readFileSync(join(DIR, 'subset_meta.json'), 'utf8'));
const INSTANCES = JSON.parse(
  gunzipSync(readFileSync(join(DIR, 'longmemeval_s_subset.json.gz'))).toString('utf8'),
);
const K = META.metric.k;
const PASS = META.metric.pass_threshold_non_abstention;

function sessionBody(turns) {
  return turns
    .map((t) => `## ${t.role}\n${t.content}`)
    .join('\n\n')
    .slice(0, 120_000);
}

function runOne(inst) {
  const home = mkdtempSync(join(tmpdir(), 'omem-lme-'));
  ensureHome(home);
  saveConfig(home, defaultConfig());
  const index = new OmemIndex(home);
  try {
    const topics = new Map();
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
    const gold = new Set(
      inst.answer_session_ids.map((s) => topics.get(s) ?? normalizeTopic(s)).filter(Boolean),
    );
    const page = searchEntriesPage(index, { query: inst.question, limit: K, staleWeight: 0.5 });
    const got = page.rows.map((r) => r.topic);
    return {
      id: inst.question_id,
      type: inst.question_type,
      abs: inst.question_id.endsWith('_abs'),
      hit: got.some((t) => gold.has(t)),
      matched: page.matched,
      top: got.slice(0, 3),
      relaxed: Boolean(page.relaxed),
    };
  } finally {
    index.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const rows = INSTANCES.map(runOne);
const nonAbs = rows.filter((r) => !r.abs);
const abs = rows.filter((r) => r.abs);
const hits = nonAbs.filter((r) => r.hit).length;
const recall = hits / nonAbs.length;
const byType = {};
for (const r of nonAbs) {
  byType[r.type] ??= { n: 0, hit: 0 };
  byType[r.type].n++;
  if (r.hit) byType[r.type].hit++;
}

console.log('=== LongMemEval cleaned → omem retrieval (NOT official score) ===');
console.log(`source: ${META.source}`);
console.log(`file: ${META.file} · ${META.dataset_version_note}`);
console.log(`arxiv: ${META.arxiv} · subset n=${META.sampling.total} seed=${META.sampling.seed}`);
console.log(`sampling: ${META.sampling.method} · ${JSON.stringify(META.sampling.counts)}`);
console.log(`metric: session Recall@${K} = ${(recall * 100).toFixed(1)}% (${hits}/${nonAbs.length})`);
console.log(`pass_threshold (local only): ${PASS}`);
console.log('by type:', Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, `${v.hit}/${v.n}`])));
console.log(
  `abstention diagnostic: related gold session in top-${K}: ${abs.filter((r) => r.hit).length}/${abs.length} (not judged)`,
);
console.log(META.metric.not_official);
if (recall < PASS) {
  console.error('FAIL: below local pass_threshold');
  process.exit(1);
}
console.log('PASS (local threshold)');
