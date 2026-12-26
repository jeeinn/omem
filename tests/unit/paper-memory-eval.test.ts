// Paper-grounded memory/recall eval: synthetic fixtures only, zero paid APIs.
// Shares tests/eval/paper-memory-map.json with scripts/eval-paper-memory.mjs.
// Maps published evaluation *ideas* onto omem's real Markdown+Git substring retrieval —
// never claims official LongMemEval / LoCoMo / MADial scores or embedding RAG.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { OmemIndex } from '../../src/core/index.js';
import { autoCommit, commitEntry } from '../../src/core/commit.js';
import { defaultConfig } from '../../src/core/config.js';
import { moveToArchive, readEntryFile, updateTopic } from '../../src/core/store.js';
import { searchEntriesPage } from '../../src/core/search.js';
import { makeHome, cleanupHome } from './helpers.js';

const MAP = JSON.parse(
  readFileSync(join(process.cwd(), 'tests', 'eval', 'paper-memory-map.json'), 'utf8'),
);

let home: string;
let index: OmemIndex;
const config = defaultConfig();
const paths = new Map<string, { path: string; rel: string }>();
let asOfRev: string;

const git = (args: string[]) => execFileSync('git', args, { cwd: home, encoding: 'utf8' }).trim();

function write(doc: { topic: string; content: string; domain?: string; confidence?: number }) {
  const r = commitEntry(home, config, index, {
    content: doc.content,
    type: 'fact',
    topic: doc.topic,
    domain: doc.domain ?? 'general',
    source: 'agent',
    confidence: doc.confidence ?? 0.55,
    overCap: 'reject',
  });
  expect(r.status).toBe('written');
  const vcs = autoCommit(home, config, `paper-eval: ${doc.topic}`, [r.path]);
  expect(vcs.status).toBe('committed');
  return { path: r.path, rel: relative(home, r.path).replace(/\\/g, '/') };
}

beforeAll(() => {
  home = makeHome();
  index = new OmemIndex(home);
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
  asOfRev = git(['rev-parse', 'HEAD']);
  for (const doc of MAP.fixtures.overwrites) paths.set(doc.topic, write(doc));
});

afterAll(() => {
  index.close();
  cleanupHome(home);
});

describe('paper-memory-map integrity', () => {
  it('lists verified sources with arXiv or DOI identifiers and honest support tags', () => {
    expect(MAP.kind).toBe('paper-memory-map');
    expect(MAP.sources.length).toBeGreaterThanOrEqual(4);
    for (const s of MAP.sources) {
      expect(s.title.length).toBeGreaterThan(10);
      expect(s.authors.length).toBeGreaterThan(0);
      expect(s.year).toBeGreaterThan(2000);
      expect(s.url).toMatch(/^https?:\/\//);
      expect(Boolean(s.arxiv || s.doi)).toBe(true);
      expect(s.verification.length).toBeGreaterThan(20);
    }
    const supports = new Set(MAP.abilities.map((a: { omem_support: string }) => a.omem_support));
    expect(supports.has('supported')).toBe(true);
    expect(supports.has('partial')).toBe(true);
    expect(supports.has('out_of_scope')).toBe(true);
  });

  it('documents embedding RAG and generative QA as out of scope (no fake scores)', () => {
    const byId = Object.fromEntries(MAP.abilities.map((a: { id: string }) => [a.id, a]));
    expect(byId['embedding-rag'].omem_support).toBe('out_of_scope');
    expect(byId['event-summarization'].omem_support).toBe('out_of_scope');
    expect(byId['contradiction-merge'].omem_support).toBe('out_of_scope');
    expect(MAP.disclaimer).toMatch(/does NOT claim/i);
  });
});

describe('paper-inspired behaviors (synthetic, offline)', () => {
  it('store-write: topic round-trips through Markdown living documents', () => {
    for (const c of MAP.cases.filter((c: { ability: string }) => c.ability === 'store-write')) {
      const loc = paths.get(c.topic);
      expect(loc).toBeDefined();
      expect(readFileSync(loc!.path, 'utf8')).toContain(c.body_contains);
    }
  });

  it('ie-single-hop: labeled topics appear within Recall@k', () => {
    for (const c of MAP.cases.filter((c: { ability: string }) => c.ability === 'ie-single-hop')) {
      const page = searchEntriesPage(index, {
        query: c.query,
        limit: c.k ?? 3,
        staleWeight: config.process.stale_weight,
      });
      const got = page.rows.map((r) => r.topic);
      for (const t of c.expected_topics) expect(got).toContain(t);
    }
  });

  it('multi-hop-retrieval: hops resolve alone; joined query is partial OR', () => {
    for (const c of MAP.cases.filter((c: { ability: string }) => c.ability === 'multi-hop-retrieval')) {
      for (const step of c.steps) {
        const page = searchEntriesPage(index, {
          query: step.query,
          limit: 10,
          staleWeight: config.process.stale_weight,
        });
        expect(page.rows.map((r) => r.topic).sort()).toEqual([...step.expected_topics].sort());
      }
      const joined = searchEntriesPage(index, {
        query: c.single_query,
        limit: 10,
        staleWeight: config.process.stale_weight,
      });
      expect(joined.rows.map((r) => r.topic).sort()).toEqual([...c.single_query_expected_topics].sort());
      expect(joined.relaxed).toBe(true);
      expect(c.single_query_relaxed).toBe(true);
    }
  });

  it('knowledge-update: latest body wins after same-topic overwrite', () => {
    for (const c of MAP.cases.filter((c: { ability: string }) => c.ability === 'knowledge-update')) {
      const page = searchEntriesPage(index, {
        query: c.query,
        limit: 10,
        staleWeight: config.process.stale_weight,
      });
      // Stale siblings may still match tokens; the updated active topic must rank first.
      expect(page.rows[0]?.topic).toBe(c.expected_first_topic);
      const body = readEntryFile(page.rows[0].path)?.body ?? '';
      expect(body).toContain(c.expected_body_contains);
      expect(body).not.toContain(c.forbidden_body_contains);
    }
  });

  it('temporal-recall: as_of surfaces the prior git snapshot body', () => {
    const cases = MAP.cases.filter(
      (c: { ability: string; product_as_of_supported?: boolean }) =>
        c.ability === 'temporal-recall' && c.product_as_of_supported,
    );
    expect(cases.length).toBeGreaterThanOrEqual(1);
    for (const c of cases) {
      const loc = paths.get(c.topic);
      expect(loc).toBeDefined();
      const page = searchEntriesPage(index, {
        query: c.query,
        as_of: asOfRev,
        limit: 10,
        staleWeight: config.process.stale_weight,
      });
      const hit = page.rows.find((r) => r.topic === c.topic);
      expect(hit).toBeDefined();
      expect(hit!.snapshotBody).toContain(c.prior_body_contains);
      expect(hit!.snapshotBody).not.toContain(c.current_body_contains);
      expect(hit!.path.startsWith(`${asOfRev}:`)).toBe(true);
    }
  });

  it('abstention: absent facts and wrong filters yield zero hits', () => {
    for (const c of MAP.cases.filter((c: { ability: string }) => c.ability === 'abstention')) {
      const page = searchEntriesPage(index, {
        query: c.query,
        domain: c.domain,
        status: c.status,
        limit: 10,
        staleWeight: config.process.stale_weight,
      });
      expect(page.rows.map((r) => r.topic)).toEqual([]);
      expect(c.expected_topics).toEqual([]);
    }
  });

  it('forgetting-exclusion: stale_weight changes ranking; cooled siblings stay labeled; archive stays out', () => {
    for (const c of MAP.cases.filter((c: { ability: string }) => c.ability === 'forgetting-exclusion')) {
      const page = searchEntriesPage(index, {
        query: c.query,
        limit: 10,
        staleWeight: c.staleWeight,
      });
      expect(page.rows[0]?.topic).toBe(c.expected_first_topic);
      if (c.expect_stale_sibling_topic) {
        const sibling = page.rows.find((r) => r.topic === c.expect_stale_sibling_topic);
        expect(sibling).toBeDefined();
        expect(sibling!.status).toBe('stale');
      }
    }
    const archived = searchEntriesPage(index, {
      query: 'never use ORM',
      limit: 10,
      staleWeight: config.process.stale_weight,
    });
    expect(archived.rows.map((r) => r.topic)).not.toContain('archived-policy');
    expect(archived.matched).toBe(0);
  });

  it('ranking-ir: higher-confidence active doc outranks low-confidence draft on same cue', () => {
    for (const c of MAP.cases.filter((c: { ability: string }) => c.ability === 'ranking-ir')) {
      const page = searchEntriesPage(index, {
        query: c.query,
        limit: 5,
        staleWeight: config.process.stale_weight,
      });
      expect(page.rows[0]?.topic).toBe(c.expected_first_topic);
    }
  });

  it('local Recall@k on the synthetic query set meets the documented threshold', () => {
    const spec = MAP.recall_at_k;
    let hits = 0;
    for (const q of spec.queries) {
      const page = searchEntriesPage(index, {
        query: q.query,
        limit: spec.k,
        staleWeight: config.process.stale_weight,
      });
      const got = new Set(page.rows.map((r) => r.topic));
      if (q.relevant.every((t: string) => got.has(t))) hits++;
    }
    const recall = hits / spec.queries.length;
    expect(recall).toBeGreaterThanOrEqual(spec.pass_threshold);
    expect(spec.note).toMatch(/Not comparable/i);
  });
});
