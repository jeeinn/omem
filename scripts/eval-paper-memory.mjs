#!/usr/bin/env node
// Offline paper-grounded memory eval harness.
// Reads tests/eval/paper-memory-map.json; zero paid APIs; isolated temp OMEM_HOME.
// Prints a bilingual summary of covered abilities, local Recall@k, and documented gaps.
// Requires: npm run build (imports from dist/).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureHome } from '../dist/core/paths.js';
import { defaultConfig, saveConfig } from '../dist/core/config.js';
import { OmemIndex } from '../dist/core/index.js';
import { autoCommit, commitEntry } from '../dist/core/commit.js';
import { moveToArchive, readEntryFile, updateTopic } from '../dist/core/store.js';
import { searchEntriesPage } from '../dist/core/search.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAP = JSON.parse(readFileSync(join(ROOT, 'tests', 'eval', 'paper-memory-map.json'), 'utf8'));
if (MAP.kind !== 'paper-memory-map') throw new Error(`unexpected kind: ${MAP.kind}`);

const home = mkdtempSync(join(tmpdir(), 'omem-paper-eval-'));
ensureHome(home);
saveConfig(home, defaultConfig());
const CONFIG = defaultConfig();
const index = new OmemIndex(home);
const paths = new Map();
const failures = [];
const git = (args) => execFileSync('git', args, { cwd: home, encoding: 'utf8' }).trim();

function write(doc) {
  const r = commitEntry(home, CONFIG, index, {
    content: doc.content,
    type: 'fact',
    topic: doc.topic,
    domain: doc.domain ?? 'general',
    source: 'agent',
    confidence: doc.confidence ?? 0.55,
    overCap: 'reject',
  });
  if (r.status !== 'written') throw new Error(`seed ${doc.topic}: ${r.status}`);
  const vcs = autoCommit(home, CONFIG, `paper-eval: ${doc.topic}`, [r.path]);
  if (vcs.status !== 'committed') throw new Error(`commit ${doc.topic}: ${vcs.status}`);
  return { path: r.path, rel: relative(home, r.path).replace(/\\/g, '/') };
}

function fail(id, detail) {
  failures.push(`${id}: ${detail}`);
}

try {
  git(['init', '-q']);
  git(['config', 'user.name', 'omem-paper-eval']);
  git(['config', 'user.email', 'omem-paper-eval@localhost']);
  for (const doc of MAP.fixtures.documents) {
    const loc = write(doc);
    paths.set(doc.topic, loc);
    if (doc.status === 'stale') {
      const changed = updateTopic(home, doc.topic, (fm) => {
        fm.status = 'stale';
      });
      if (changed) index.upsert(changed.entry, changed.path, readFileSync(changed.path, 'utf8'));
    } else if (doc.status === 'archived') {
      const changed = moveToArchive(home, doc.topic);
      if (changed) {
        index.upsert(changed.entry, changed.path, readFileSync(changed.path, 'utf8'));
        paths.set(doc.topic, {
          path: changed.path,
          rel: relative(home, changed.path).replace(/\\/g, '/'),
        });
      }
    }
  }
  const asOfRev = git(['rev-parse', 'HEAD']);
  for (const doc of MAP.fixtures.overwrites) paths.set(doc.topic, write(doc));

  for (const c of MAP.cases) {
    if (c.ability === 'store-write') {
      const text = readFileSync(paths.get(c.topic).path, 'utf8');
      if (!text.includes(c.body_contains)) fail(c.id, `missing ${c.body_contains}`);
      continue;
    }
    if (c.ability === 'ie-single-hop') {
      const page = searchEntriesPage(index, { query: c.query, limit: c.k ?? 3, staleWeight: CONFIG.process.stale_weight });
      const got = page.rows.map((r) => r.topic);
      for (const t of c.expected_topics) if (!got.includes(t)) fail(c.id, `expected ${t} in ${JSON.stringify(got)}`);
      continue;
    }
    if (c.ability === 'multi-hop-retrieval') {
      for (const step of c.steps) {
        const page = searchEntriesPage(index, { query: step.query, limit: 10, staleWeight: CONFIG.process.stale_weight });
        const got = [...page.rows.map((r) => r.topic)].sort();
        const want = [...step.expected_topics].sort();
        if (JSON.stringify(got) !== JSON.stringify(want)) fail(c.id, `hop ${step.query}: ${JSON.stringify(got)}`);
      }
      const joined = searchEntriesPage(index, { query: c.single_query, limit: 10, staleWeight: CONFIG.process.stale_weight });
      if (!joined.relaxed) fail(c.id, 'expected relaxed OR');
      continue;
    }
    if (c.ability === 'knowledge-update') {
      const page = searchEntriesPage(index, { query: c.query, limit: 10, staleWeight: CONFIG.process.stale_weight });
      if (page.rows[0]?.topic !== c.expected_first_topic) {
        fail(c.id, `first=${page.rows[0]?.topic} want=${c.expected_first_topic}`);
      }
      const body = readEntryFile(page.rows[0]?.path)?.body ?? '';
      if (!body.includes(c.expected_body_contains)) fail(c.id, `missing current ${c.expected_body_contains}`);
      if (body.includes(c.forbidden_body_contains)) fail(c.id, `stale prior still present`);
      continue;
    }
    if (c.ability === 'temporal-recall' && c.product_as_of_supported) {
      const page = searchEntriesPage(index, {
        query: c.query,
        as_of: asOfRev,
        limit: 10,
        staleWeight: CONFIG.process.stale_weight,
      });
      const hit = page.rows.find((r) => r.topic === c.topic);
      if (!hit?.snapshotBody?.includes(c.prior_body_contains)) fail(c.id, 'as_of prior missing');
      continue;
    }
    if (c.ability === 'abstention') {
      const page = searchEntriesPage(index, {
        query: c.query,
        domain: c.domain,
        status: c.status,
        limit: 10,
        staleWeight: CONFIG.process.stale_weight,
      });
      if (page.rows.length !== 0) fail(c.id, `expected abstain, got ${page.rows.map((r) => r.topic)}`);
      continue;
    }
    if (c.ability === 'forgetting-exclusion') {
      const page = searchEntriesPage(index, { query: c.query, limit: 10, staleWeight: c.staleWeight });
      if (page.rows[0]?.topic !== c.expected_first_topic) {
        fail(c.id, `first=${page.rows[0]?.topic} want=${c.expected_first_topic}`);
      }
      continue;
    }
    if (c.ability === 'ranking-ir') {
      const page = searchEntriesPage(index, { query: c.query, limit: 5, staleWeight: CONFIG.process.stale_weight });
      if (page.rows[0]?.topic !== c.expected_first_topic) fail(c.id, `rank first=${page.rows[0]?.topic}`);
    }
  }

  let recallHits = 0;
  for (const q of MAP.recall_at_k.queries) {
    const page = searchEntriesPage(index, {
      query: q.query,
      limit: MAP.recall_at_k.k,
      staleWeight: CONFIG.process.stale_weight,
    });
    const got = new Set(page.rows.map((r) => r.topic));
    if (q.relevant.every((t) => got.has(t))) recallHits++;
  }
  const recall = recallHits / MAP.recall_at_k.queries.length;
  if (recall < MAP.recall_at_k.pass_threshold) {
    fail('recall_at_k', `Recall@${MAP.recall_at_k.k}=${recall} < ${MAP.recall_at_k.pass_threshold}`);
  }

  const bySupport = { supported: [], partial: [], out_of_scope: [] };
  for (const a of MAP.abilities) bySupport[a.omem_support]?.push(a);

  console.log('=== omem paper-grounded memory eval (offline) ===');
  console.log(`Sources: ${MAP.sources.map((s) => s.id).join(', ')}`);
  console.log(`Cases: ${MAP.cases.length} · Failures: ${failures.length}`);
  console.log(`Local Recall@${MAP.recall_at_k.k}: ${(recall * 100).toFixed(0)}% (${recallHits}/${MAP.recall_at_k.queries.length})`);
  console.log(`Note: ${MAP.recall_at_k.note}`);
  console.log('');
  console.log('EN — Ability coverage');
  for (const [k, list] of Object.entries(bySupport)) {
    console.log(`  ${k}: ${list.map((a) => a.id).join(', ') || '(none)'}`);
  }
  console.log('');
  console.log('ZH — 能力覆盖');
  console.log(`  已支持: ${bySupport.supported.map((a) => a.id).join(', ')}`);
  console.log(`  部分支持: ${bySupport.partial.map((a) => a.id).join(', ')}`);
  console.log(`  明确不在范围: ${bySupport.out_of_scope.map((a) => a.id).join(', ')}`);
  console.log('');
  console.log(MAP.disclaimer);
  if (failures.length) {
    console.error('\nFAILURES');
    for (const f of failures) console.error('  -', f);
    process.exitCode = 1;
  } else {
    console.log('Result: all paper-map cases passed (synthetic).');
  }
} finally {
  index.close();
  rmSync(home, { recursive: true, force: true });
}
