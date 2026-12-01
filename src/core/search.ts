// 检索引擎（B 阶段：内存扫描 + 确定性排序；规格 §8 / 重构方案 §12）。
// 语料量级下暴力子串匹配是 1–2ms，不建倒排、不用 bm25：
// 排序规则必须是可解释、可复算的——命中词数 → 置信度（stale × weight）→ last_confirmed。
// D2：`verified` 已删，排序里也没有它：信任只剩 confidence 一个数字。
// 会话只搜 `## user` 证据域：assistant 段不能当证据，也不该出现在检索结果里。
import type { OmemIndex, EntryRow } from './index.js';
import { readAsOf } from './history.js';
import type { AsOfRow } from './history.js';
import { evidenceUserText, readStoredSession } from '../collect/session-store.js';
import { queryTokens } from './query-tokens.js';

export interface SearchQuery {
  /** 关键词。可省略——省略时必须给 topic，否则返回空。 */
  query?: string;
  /** 活文档主题，精确匹配。 */
  topic?: string;
  /** 显式状态集合（active / stale / archived）。给了就覆盖默认的「排除归档」。 */
  status?: string[];
  domain?: string;
  project?: string;
  all?: boolean;
  limit?: number;
  staleWeight?: number;
  /** 只读历史视图：ISO 时间戳 / HEAD~N / commit sha。命中行带 snapshotBody，不可作为写入基线。 */
  as_of?: string;
}

export interface SearchPage {
  rows: EntryRow[];
  /** 满足过滤条件的总数（不受 limit 影响）。 */
  matched: number;
  /** as_of 解析出的提交 sha 与时间；非历史查询时缺席。 */
  snapshot?: { rev: string; committedAt: string; count: number };
  /** 实际参与匹配的 token（已剥离中文疑问词/虚词）。 */
  tokens?: string[];
  /**
   * true 表示严格 AND 没有命中，退回了 OR。
   * 两个及以上 token 都会触发，包括调用方用空格分开的词。
   * 已有全词命中时不会掺进部分结果。
   */
  relaxed?: boolean;
}

function charLen(s: string): number {
  return [...s].length;
}

interface Ranked {
  row: EntryRow;
  hits: number;
  score: number;
}

/**
 * 过滤 + 打分 + 排序（唯一裁决点）。
 *
 * `rows` 由调用方提供：当前索引走 `index.rows()`，as_of 走 git 时点快照。
 * 两套来源共用这一份裁决逻辑——历史视图不得自带第二套排序口径。
 * 过滤与排序分开的理由：`matched` 要在截断前算总数，
 * 而排序只在「有查询词」时才需要——纯 topic 查询按 created 倒序，与历史口径一致。
 *
 * `matchAll` 只在 OR 回退时传 false：命中任意一个 token 即保留，`hits` 仍用于排序。
 */
function rank(
  rows: { row: EntryRow; lower: string }[],
  q: SearchQuery,
  tokens: string[],
  staleWeight: number,
  matchAll = true,
): Ranked[] {
  const out: Ranked[] = [];
  for (const { row, lower } of rows) {
    if (q.status && q.status.length > 0) {
      if (!q.status.includes(row.status)) continue;
    } else if (!q.all && row.status === 'archived') {
      continue;
    }
    if (q.topic && row.topic !== q.topic) continue;
    if (q.domain && row.domain !== q.domain) continue;
    if (q.project && (row.project ?? '') !== q.project) continue;

    let hits = 0;
    if (tokens.length > 0) {
      const haystack = `${row.title}\n${lower}\n${row.tags}`.toLowerCase();
      let all = true;
      for (const t of tokens) {
        if (haystack.includes(t)) hits++;
        else if (matchAll) {
          all = false;
          break;
        }
      }
      if (matchAll && !all) continue;
      if (!matchAll && hits === 0) continue;
    }

    const weight = row.status === 'stale' ? staleWeight : 1;
    out.push({ row, hits, score: hits * 1000 + row.confidence * weight * 100 });
    }
  out.sort((a, b) => {
    if (b.hits !== a.hits) return b.hits - a.hits;
    if (b.score !== a.score) return b.score - a.score;
    return (b.row.last_confirmed || '').localeCompare(a.row.last_confirmed || '');
  });
  return out;
}

/** 逐条检索并返回命中总数。MCP 需要「matched M · showing N」两句话，故同时给两个数。 */
export function searchEntriesPage(index: OmemIndex, q: SearchQuery): SearchPage {
  const query = (q.query ?? '').trim();
  const limit = q.limit && q.limit > 0 ? Math.floor(q.limit) : 3;
  const staleWeight = q.staleWeight ?? 0.5;

  // 中文整句在这里被拆成关键词：疑问词/虚词剥离见 core/query-tokens.ts。
  const parsed = queryTokens(query);
  const tokens = parsed.tokens;

  // as_of：把当前行换成 git 时点快照行，后续过滤/打分/排序完全共用。
  // 历史行带 snapshotBody，调用方读详情必须用它，不能用 path 读当前磁盘正文。
  let source: { row: EntryRow; lower: string }[] = index.rows();
  let snapshot: SearchPage['snapshot'];
  if (q.as_of) {
    const history = readAsOf(index.home, q.as_of);
    snapshot = { rev: history.rev, committedAt: history.committedAt, count: history.rows.length };
    source = history.rows.map((r) => ({ row: r, lower: r.snapshotBody.toLowerCase() }));
  }

  if (!query) {
    if (!q.topic) return { rows: [], matched: 0, ...(snapshot ? { snapshot } : {}) };
    const rows = rank(source, q, [], staleWeight)
      .map((r) => r.row)
      .sort((a, b) => (b.created || '').localeCompare(a.created || ''));
    return { rows: rows.slice(0, limit), matched: rows.length, ...(snapshot ? { snapshot } : {}) };
  }

  let ranked = rank(source, q, tokens, staleWeight);
  // 全词命中排他。一个都没有时，空格多词和停用词切开的整句一样按命中词数回退。
  let relaxed = false;
  if (ranked.length === 0 && tokens.length > 1) {
    const any = rank(source, q, tokens, staleWeight, false);
    if (any.length > 0) {
      ranked = any;
      relaxed = true;
    }
  }
  const rows = ranked.slice(0, limit).map((r) => ({ ...r.row, rank: -r.hits }));
  return {
    rows,
    matched: ranked.length,
    ...(snapshot ? { snapshot } : {}),
    tokens,
    ...(relaxed ? { relaxed } : {}),
  };
}

/** 只要结果集的调用方（CLI、内部流程）用这个，签名保持不变。 */
export function searchEntries(index: OmemIndex, q: SearchQuery): EntryRow[] {
  return searchEntriesPage(index, q).rows;
}

export interface SessionHit {
  session_key: string;
  path: string;
  project_fp: string;
  last_ts: string;
  /** 命中片段：截取自 `## user` 段；命中只落在 assistant 段时为空串。 */
  snippet?: string;
  absorbed?: boolean;
}

export interface SessionPage {
  hits: SessionHit[];
  /** 严格 AND 落空、按命中词数回退后为 true。默认检索不放宽。 */
  relaxed?: boolean;
}

/**
 * 统计 `needle` 在 `hay` 中出现的次数（非重叠，与 `split(needle).length - 1` 等价）。
 *
 * 为什么不用 split：split 会为每次出现分配一个子串数组，会话槽位一多就是纯粹的垃圾。
 * indexOf 循环零分配，热路径（每会话 × 每 token）上差别是数量级的。
 */
function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i === -1) break;
    n++;
    from = i + needle.length;
  }
  return n;
}

/**
 * 只查会话原文，不返回 knowledge 结论。默认严格 AND。
 *
 * 印证探测走这里：放宽会把只含半句的会话挤进前几名。
 * CLI / MCP 用 `searchSessionsPage(..., { relax: true })`。
 */
export function searchSessions(index: OmemIndex, query: string, limit = 3): SessionHit[] {
  return searchSessionsPage(index, query, limit).hits;
}

/**
 * 会话检索。`relax` 时与结论检索同一条规则：全词命中优先，否则按命中词数回退。
 * 摘录用这条会话里真正出现的词，不拿查询的第一个词去截一段对不上的原文。
 */
export function searchSessionsPage(
  index: OmemIndex,
  query: string,
  limit = 3,
  opts?: { relax?: boolean },
): SessionPage {
  const q = query.trim();
  if (!q) return { hits: [] };
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const collect = (matchAll: boolean): { hit: SessionHit; tokenHits: number; occurrences: number }[] => {
    const scored: { hit: SessionHit; tokenHits: number; occurrences: number }[] = [];
    for (const { rec, lowerUserText } of index.sessionSlots()) {
      let tokenHits = 0;
      let occurrences = 0;
      let all = true;
      let needle = '';
      for (const t of tokens) {
        const n = countOccurrences(lowerUserText, t);
        if (n > 0) {
          tokenHits++;
          occurrences += n;
          if (!needle) needle = t;
        } else if (matchAll) {
          all = false;
          break;
        }
      }
      if (matchAll && !all) continue;
      if (!matchAll && tokenHits === 0) continue;
      scored.push({
        tokenHits,
        occurrences,
        hit: {
          session_key: rec.session_id,
          path: rec.path,
          project_fp: rec.project_fp,
          last_ts: rec.last_ts,
          snippet: evidenceSnippet(rec.path, needle),
        },
      });
    }
    // 词数相同才比出现次数，单 token 查询的旧排序因此不变。
    scored.sort((a, b) => b.tokenHits - a.tokenHits || b.occurrences - a.occurrences);
    return scored;
  };

  let scored = collect(true);
  let relaxed = false;
  if (scored.length === 0 && opts?.relax && tokens.length > 1) {
    const any = collect(false);
    if (any.length > 0) {
      scored = any;
      relaxed = true;
    }
  }
  return {
    hits: scored.slice(0, limit).map((s) => s.hit),
    ...(relaxed ? { relaxed } : {}),
  };
}

/** 在 `## user`（剥净元数据）上取命中窗口；读不到文件或只在 assistant 段命中时返回空串。 */
function evidenceSnippet(path: string, needle: string): string {
  const stored = readStoredSession(path);
  if (!stored) return '';
  return manualSnippet(evidenceUserText(stored.body), needle);
}

/**
 * 命中位置附近的手工片段：code point 定位（中文不会被 UTF-16 截半）、
 * 大小写不敏感、换行压成空格。
 */
export function manualSnippet(content: string, needle: string, radius = 40): string {
  if (!content || !needle) return '';
  const at = content.toLowerCase().indexOf(needle.toLowerCase());
  if (at < 0) return '';
  const chars = [...content];
  const start = [...content.slice(0, at)].length;
  const len = charLen(needle);
  const from = Math.max(0, start - radius);
  const to = Math.min(chars.length, start + len + radius);
  const body = chars.slice(from, to).join('').replace(/\s+/g, ' ').trim();
  return (from > 0 ? '…' : '') + body + (to < chars.length ? '…' : '');
}
