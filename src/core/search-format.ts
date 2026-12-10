// 零命中文案的唯一实现：CLI 与 MCP 共用。
//
// 为什么抽出来：MCP 侧原先只有一句 "No memories found"，而 domain / project 拼错时
// 输出与"库里真的没有这件事"完全相同——调用方会得出「用户没记过」的错误结论。
// CLI 侧另有一份措辞不同的 Tip，两边长期各自演化。
export interface NoHitsContext {
  query?: string;
  topic?: string;
  domain?: string;
  project?: string;
  /**
   * 规范化后的查询（剥离过中文疑问词/虚词）。
   * 与原文不同时必须说出来：用户以为自己在问整句，检索实际只看几个关键词。
   */
  normalizedQuery?: string;
  /** 严格 AND 未命中、已退回 OR 时为 true。 */
  relaxed?: boolean;
}

/** 有命中、但没有任何一条含全部词时，CLI 与 MCP 共用这一句。 */
export const PARTIAL_MATCH_LINE = 'Partial match: no single result contains every word.';

export interface NoHitsOptions {
  /** CLI 额外提示 --all（MCP 用 status 参数表达同一件事）。 */
  cli?: boolean;
}

/**
 * 生成零结果说明。返回值是行数组，调用方决定用 console.log 还是拼进 MCP 响应。
 *
 * 核心区别：带过滤条件时，必须把「可能写错」这个可能性说出来。
 * 没有这句，模型会把「过滤器不匹配」误当成「记忆不存在」。
 */
export function formatNoHits(ctx: NoHitsContext, opts: NoHitsOptions = {}): string[] {
  const query = (ctx.query ?? '').trim();
  const lines: string[] = [];

  if (!query && ctx.topic) {
    lines.push(`No document found for topic "${ctx.topic}".`);
  } else if (query) {
    lines.push(`No memories found matching "${query}".`);
    const normalized = (ctx.normalizedQuery ?? '').trim();
    if (normalized && normalized !== query.toLowerCase()) {
      lines.push(`Interpreted as: ${normalized} (question words and particles are dropped).`);
    }
  } else {
    lines.push('Nothing to search: pass a query, or a topic.');
  }

  const filters: string[] = [];
  if (ctx.domain) filters.push(`domain="${ctx.domain}"`);
  if (ctx.project) filters.push(`project="${ctx.project}"`);
  if (ctx.topic && query) filters.push(`topic="${ctx.topic}"`);

  if (filters.length > 0) {
    lines.push('');
    lines.push(`Filters in effect: ${filters.join(', ')}. These must match stored values exactly —`);
    lines.push('- `domain` is a normalized slug (e.g. coding, general), not a free-form label.');
    lines.push('- `project` is a stored fingerprint such as "local:35651ad7" or a bare 12-char hash; a filesystem path never matches.');
    lines.push('- `topic` is the frontmatter topic of a living document, not a project name.');
    lines.push('Drop the filter and retry before concluding the memory does not exist; copy valid values from a previous result line or PROCESS.md.');
  }

  if (query) {
    lines.push('');
    // B 阶段起检索是纯子串匹配（内存扫描），不再有 FTS5 trigram 的 3 字符门槛。
    // 多词查询：全词命中优先，否则回退并标记部分匹配；提示不能再教「每词必须命中」。
    lines.push('Tip: words are matched as literal substrings. A result containing every word ranks first; otherwise partial matches are returned and marked. Two or three key nouns beat a full sentence.');
    // 已经替用户切开过一次还查不到：明确说「放宽也没找到」，别再让他以为是切词没切好。
    if (ctx.relaxed) {
      lines.push('Already relaxed to "any word matches" and still nothing — the words themselves are probably not in your memory.');
    }
    // F-02：零命中最常见的根因不是查询写错，而是 knowledge/ 里还没有活文档
    // （sync 只采原文，必须 process 或当场 save_memory 才会产出结论）。
    // 给三个可立即走的出口，避免「搜不到」成为流程断点。
    // CLI 与 MCP 共用本函数，但出口要写成各自调用方真正能执行的形态。
    lines.push('');
    lines.push('Next options:');
    if (opts.cli) {
      lines.push('- Search raw session text: omem search --sessions "..." (only the ## user lines are indexed).');
      lines.push('- Remember this now: omem add "<content>" --topic <name>.');
      lines.push('- Distill collected sessions into notes: omem process (after omem sync; needs a model).');
      lines.push('Tip: add --all to include archived entries.');
    } else {
      lines.push('- Search raw session text: search_memory(query, scope="sessions").');
      lines.push('- Remember this now: save_memory(topic, content).');
      lines.push('- Distill collected sessions: run omem process after omem sync (needs a model).');
      lines.push('Tip: archived entries are excluded by default; pass status to include them.');
    }
  }
  return lines;
}
