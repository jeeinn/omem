// 检索引擎（内存扫描 + 确定性排序；规格 §8 / 重构方案 §12）。
// 语料量级下暴力子串匹配是 1–2ms，不建倒排表、不建持久索引：
// 排序规则必须是可解释、可复算的——idf 加权的子串匹配（BM25 在 b=0 时的退形式）
// → 置信度乘子（stale × weight）→ 命中词数 → last_confirmed → topic（全序）。
// `df` 逐查询现算：中文查询词是任意子串、词表无界，预建 df 等于建 n-gram 倒排表。
// D2：`verified` 已删，排序里也没有它：信任只剩 confidence 一个数字。
// 会话只搜 `## user` 证据域：assistant 段不能当证据，也不该出现在检索结果里。
import type { OmemIndex, EntryRow } from './index.js';
import { readAsOf } from './history.js';
import type { AsOfRow } from './history.js';
import { evidenceUserText, readStoredSession } from '../collect/session-store.js';
import { orFallbackTokens, queryTokens } from './query-tokens.js';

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
 * 打分参数集中一处：可复算、可对照，禁止散落在表达式里。
 *
 * `k1`：tf 饱和速度。1.6 来自对 5 条判据（词频/降权双向/置信度优先/堆词护栏）的参数扫描，
 * 文献默认的 1.2 在词频用例上不通过。见 `docs/omem-v0.8.0-检索排序改造.md` §4。
 *
 * `wTitle` 是 2 而不是 3：`title = deriveTitle(body)` 取正文首行，而 `lower` 是整篇正文，
 * 标题命中会被 body 再计一次，**净效果 2 + 1 = 3**。改成 3 会让标题权重变成 4×。
 *
 * 由此产生的显式决定：tf 的上界（k1+1 = 2.6）大于置信度的乘子域（1.65），所以词频可以
 * 压过置信度。相关度是一阶信号，置信度是乘子；堆词由饱和上界兜住（200 次重复只比 3 次
 * 高 1.5×，配低置信度无法反超）。
 */
const RANK = { k1: 1.6, wTitle: 2, wTags: 2, wBody: 1, confFloor: 0.5 } as const;

/**
 * Lucene 形式的 idf：`+1` 保证恒 > 0。
 *
 * 不能用 raw 形式 `ln((N - df + 0.5) / (df + 0.5))`：df > N/2 时会转负，
 * 常见词会拿到负贡献，把分数推到 0 以下。
 *
 * 导出是为了让「可复算」可测：调用方与测试可以用同一个函数核对分数。
 */
export function idf(n: number, df: number): number {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

/**
 * tf 饱和：`b = 0` 时 BM25 的退形式。
 *
 * `tf = 1` 时正好是 1.0——「正文出现一次 = 1 分」，所以字段权重可以按「等价正文次数」读。
 * 上界是 `k1 + 1 = 2.6`，出现 40 次与出现 400 次的差别被压到 1.03×。
 */
export function tfWeight(tf: number): number {
  return (tf * (RANK.k1 + 1)) / (tf + RANK.k1);
}

/** 分数先量化到 1e-6 再比较：`Math.log` 是近似实现，跨 Node/OS 末位可能不同。 */
function quantize(x: number): number {
  return Math.round(x * 1e6) / 1e6;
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
 *
 * 两遍遍历：第一遍过滤 + 字段词频 + 累计 df，第二遍做成员判定与打分。
 * df 的统计域是「过滤后、成员判定前」的语料（BM25 的 collection 语义），
 * 所以第一遍**不能**像旧实现那样在 AND 落空时 `break`——那会让 df 系统性少计。
 */
function rank(
  rows: { row: EntryRow; lower: string }[],
  q: SearchQuery,
  tokens: string[],
  staleWeight: number,
  matchAll = true,
): Ranked[] {
  const T = tokens.length;
  const stats: { row: EntryRow; hits: number; tf: number[] }[] = [];
  const df = new Array<number>(T).fill(0);

  for (const { row, lower } of rows) {
    if (q.status && q.status.length > 0) {
      if (!q.status.includes(row.status)) continue;
    } else if (!q.all && row.status === 'archived') {
      continue;
    }
    if (q.topic && row.topic !== q.topic) continue;
    if (q.domain && row.domain !== q.domain) continue;
    if (q.project && (row.project ?? '') !== q.project) continue;

    if (T === 0) {
      stats.push({ row, hits: 0, tf: [] });
      continue;
    }

    // 字段分开算，不再拼成一个 haystack：标题/标签的权重需要各自可见。
    const lowerTitle = row.title.toLowerCase();
    const lowerTags = row.tags.toLowerCase();
    const tf = new Array<number>(T).fill(0);
    let hits = 0;
    for (let i = 0; i < T; i++) {
      const t = tokens[i];
      const v =
        RANK.wTitle * countOccurrences(lowerTitle, t) +
        RANK.wTags * countOccurrences(lowerTags, t) +
        RANK.wBody * countOccurrences(lower, t);
      if (v > 0) {
        tf[i] = v;
        hits++;
        df[i]++;
      }
    }
    stats.push({ row, hits, tf });
  }

  const n = stats.length;
  const idfs = tokens.map((_, i) => idf(n, df[i]));

  const out: Ranked[] = [];
  for (const s of stats) {
    if (T > 0) {
      // 与旧实现的 `all` 标志等价：AND 要求每个 token 都命中，OR 要求至少一个。
      if (matchAll ? s.hits !== T : s.hits === 0) continue;
    }
    let sum = 0;
    for (let i = 0; i < T; i++) {
      if (s.tf[i] > 0) sum += idfs[i] * tfWeight(s.tf[i]);
    }
    const weight = s.row.status === 'stale' ? staleWeight : 1;
    out.push({ row: s.row, hits: s.hits, score: quantize(sum * (RANK.confFloor + s.row.confidence * weight)) });
  }

  // 四键全序：末位用 topic（唯一身份）把 readdir 序彻底排除在排序之外。
  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.hits !== a.hits) return b.hits - a.hits;
    return (
      (b.row.last_confirmed || '').localeCompare(a.row.last_confirmed || '') ||
      a.row.topic.localeCompare(b.row.topic)
    );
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
  // OR 回退丢掉英文虚词（use/the/…）：否则「never use ORM」会因 use 误召回 unrelated 文档。
  let relaxed = false;
  if (ranked.length === 0 && tokens.length > 1) {
    const orTokens = orFallbackTokens(tokens);
    if (orTokens.length > 0) {
      const any = rank(source, q, orTokens, staleWeight, false);
      if (any.length > 0) {
        ranked = any;
        relaxed = true;
      }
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
  const collect = (
    matchTokens: string[],
    matchAll: boolean,
  ): { hit: SessionHit; tokenHits: number; occurrences: number }[] => {
    const scored: { hit: SessionHit; tokenHits: number; occurrences: number }[] = [];
    for (const { rec, lowerUserText } of index.sessionSlots()) {
      let tokenHits = 0;
      let occurrences = 0;
      let all = true;
      let needle = '';
      for (const t of matchTokens) {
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

  let scored = collect(tokens, true);
  let relaxed = false;
  if (scored.length === 0 && opts?.relax && tokens.length > 1) {
    const orTokens = orFallbackTokens(tokens);
    if (orTokens.length > 0) {
      const any = collect(orTokens, false);
      if (any.length > 0) {
        scored = any;
        relaxed = true;
      }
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
