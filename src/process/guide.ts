// 档 2：把待加工主题写成 PROCESS.md。omem 不调用模型，终端也不再打印这份清单。
//
// 本模块负责「算待办 + 渲染 + 落盘」三件事，放在一起是为了让 core/commit.ts
// 能在写入成功后直接刷新 PROCESS.md——core 不能依赖 process/pipeline.ts
// （pipeline 依赖 core，会成环），但依赖 process/guide.ts 不会。
import { readFileSync, statSync } from 'node:fs';
import { files } from '../core/paths.js';
import { atomicWrite } from '../core/util.js';
import { appendLog } from '../core/log.js';
import { deriveTitle } from '../core/entry.js';
import { listEntries } from '../core/store.js';
import { readStoredSession, sessionUserHash, splitSessionKey } from '../collect/session-store.js';
import { buildAutomationCorpus, classifySession } from './automation.js';
// 队列侧与清单侧共用同一个「已加工」判定：两套判据分叉是 S3 那个漂移的根。
import { classifySession as classifyQueueSession } from './queue.js';
import { loadTopicSnapshot } from './topics.js';
import { generateMemoryIndex } from '../core/lifecycle.js';
import { noteDegradation } from './degrade-log.js';
import { RULE_CONFIDENCE, RULE_EVIDENCE } from '../context/instructions.js';
import type { OmemConfig } from '../core/config.js';
import type { OmemIndex } from '../core/index.js';

export interface GuideSessionRef {
  path: string;
  sessionId: string;
  agent: string;
  /**
   * 同一 `## user` 文本的会话数（显示层折叠用）；1 或缺省 = 无重复。
   *
   * 它**只**说明「这 N 份的用户原话相同」——assistant 的回答各不相同（实测 25/26 组
   * 实质不同），所以不能当成「读一份就够」。字段名保留 `copies` 是为了不动折叠逻辑，
   * 渲染出来的标记才是给 Agent 看的那句话。
   */
  copies?: number;
  /**
   * v0.5.0 S1-b：只读的自动化会话标记。`signals` 只用于渲染与写 logs，
   * 绝不写 skip 台账、不改任何 frontmatter 或 confidence。
   */
  automationSignals?: string[];
}

export interface GuideTopic {
  /** 分组名 = project fingerprint。**它不是 topic**（D1-B′）：一个项目可以有多份活文档。 */
  project: string;
  /** 组内最新那份活文档的 topic，仅用于「先更新这一份」的默认指向。 */
  docTopic?: string;
  docTitle?: string;
  /** 组内其它活文档的 topic。只说「还有 3 份」等于死信息。 */
  otherTopics?: string[];
  sessions: GuideSessionRef[];
  /** 组内最近活跃时间（排序用）：大组优先进渲染窗口。 */
  lastTs?: string;
}

const BATCH = 5;

export interface SkipRecord {
  session_id: string;
  agent?: string;
  /** noise | duplicate | no-value | agent-authored */
  reason: string;
  decided_at: string;
}

/** 读 skip 台账；文件缺失/损坏时降级为空（不阻塞清单渲染），损坏留给 skip 命令修。 */
/** skip 台账里的会话视同已处理：退出待吸收清单，但会话文件原样保留。 */
export function skippedSessionIds(home: string): Set<string> {
  return new Set(loadSkipLedger(home).map((r) => r.session_id));
}

export function loadSkipLedger(home: string): SkipRecord[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(files.skipLedger(home), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((r): r is SkipRecord => !!r && typeof (r as SkipRecord).session_id === 'string');
  } catch {
    return [];
  }
}
const NL = '\n';
/** 渲染用反引号（避免在模板串里逐处转义）。 */
const BT = '`';
const LONG_BYTES = 100 * 1024;

/**
 * PROCESS.md 的字节预算（beta.9 / T04，F3；beta.9.1 按宿主实测校正）。
 *
 * 判据不是「文件有多大」，是**宿主 `Read` 什么时候拒**：它按 `字符数 ÷ 4 > 20000` 估算 token，
 * 也就是约 **80,000 字符**才拒绝（现场 80,310 B 的文件 est 20,060 = 刚好被拒，就是这个算法）。
 * 45,000 的依据：
 *   - 会话行实测单价 ≈ 42 B（裸 uuid 36 + 缩进/反引号/换行），546 行 ≈ 22.9 KB；
 *     45,000 可容纳约 640 行会话 + 58 行 topic + 头部；
 *   - est ≈ 45,000 / 4 = 11,250 tokens，离 20,000 的上限留 44% 余量——宿主上限若按
 *     CJK 更严的 tokenizer 收紧，仍有空间；
 *   - 真实仓同批 1,101 份会话实测 546 会话行 ≈ 31.6 KB，即本预算下 **0 隐藏**。
 * 取 30,000（上一版）是按「25% 余量」拍的，没有判据，结果真实数据只剩 30 B 余量、藏了 30 份。
 * 也不许取到接近 80,000：那是拒绝的硬顶，没有余量。
 *
 * 预算触发时按阶梯降级（见 renderGuide），每级都不删头部；降级必然留标记。
 */
export const GUIDE_MAX_BYTES = 45_000;

export interface ExistingTopic {
  /** 主题名同时就是文件名：调用方要的就是它。 */
  name: string;
  confidence: number;
  created: string;
  /** 它来自哪个项目指纹（D1-B′：project 只是元数据，topic 才是身份）。 */
  project?: string;
}

/**
 * 已存在的 active 主题（按最近创建排序）。
 *
 * 为什么写进 PROCESS.md：Agent 读这份文件决定怎么写回，但它原本只看到项目分组名
 * （project_fp，不是 topic），完全不知道库里已有 25 个主题叫什么。于是它只能自己
 * 新造一个名字——同一主题于是有了两份活文档。这份清单就是它的词表。
 *
 * D1-B′：topic 就是身份，这份清单就是 Agent 的词表——它复用名字就是覆盖同一份活文档，
 * 不需要另外拿 id（supersedes 那一整套已经不存在了）。
 */
export function collectExistingTopics(home: string): ExistingTopic[] {
  // 快照已按 created 从新到旧排序，且同 topic 只留最新一份——这里只做字段投影，
  // 不再自己扫一遍目录（S5：字段口径必须只有一处定义）。
  return loadTopicSnapshot(home).map((t) => ({
    name: t.topic,
    confidence: t.confidence,
    created: t.created,
    project: t.project,
  }));
}

/**
 * 既有主题全量列出（beta.9 / T04）。
 *
 * 此前只列 15 条 + `…N more`，而这一段只占全文 1.6%——让 Agent 回 CLI 跑 `omem topic list`
 * 发现名字，比直接把 43 条全列出来贵得多，且分页会让它看不到全量词表 → 新造 topic 名 →
 * 加剧碎片化。
 *
 * 超预算时按「信息价值」降级，不是按「列宽」降级：**主题名是最有价值的列**
 * （写回时直接复用它），所以先丢 `confidence · created` 这两列装饰，最后才丢名字。
 * 反过来（先丢名字）会把一次写入变成「再来一次 search_memory 查名字」——省字节但费往返，
 * 与 T04 的目标相反。
 */
type TopicColumnMode = 'full' | 'compact' | 'names';
// full   = 名字 + confidence + created + project
// compact= 名字 + project（丢掉两个装饰列）
// names  = 只有名字

function renderExistingTopics(lines: string[], existing: ExistingTopic[], mode: TopicColumnMode = 'full'): void {
  if (existing.length === 0) return;
  lines.push('## Topics');
  lines.push('');
  lines.push('Reuse one of these names when the sessions belong to it. A new name starts a second living document for the same subject.');
  lines.push('The project column says where that document came from — a session listed under that project usually belongs to it.');
  lines.push('');
  for (const t of existing) {
    if (mode === 'full') {
      const proj = t.project ? ` · project ${t.project}` : '';
      lines.push(`- ${BT}${t.name}${BT}  ${t.confidence.toFixed(2)} · ${(t.created || '').slice(0, 10)}${proj}`);
    } else if (mode === 'compact') {
      // 降级时先丢 confidence · created，保留 project：名字回答「叫什么」，project 回答「属于哪边」。
      const proj = t.project ? ` · project ${t.project}` : '';
      lines.push(`- ${BT}${t.name}${BT}${proj}`);
    } else {
      lines.push(`- ${BT}${t.name}${BT}`);
    }
  }
  lines.push('');
}

/** renderGuide 的可选行为：预算与降级回调（纯函数，落日志由调用方做）。 */
export interface GuideRenderOpts {
  /** 字节预算，默认 GUIDE_MAX_BYTES。 */
  maxBytes?: number;
  /** 发生降级时回调（只在 level > 0 时触发，历史调用方按这个语义用）。 */
  onDegrade?: (info: { level: number; groupCap: number | null; bytes: number }) => void;
  /**
   * 每次渲染都回调，含 level 0。降级日志需要它来判断「恢复了」——只靠 onDegrade
   * 永远看不到回到 0 的那一次。
   */
  onRendered?: (info: { level: number; groupCap: number | null; bytes: number }) => void;
}

/** 一次渲染的形态参数：由预算决定，不由调用方决定。 */
interface RenderShape {
  /** 0 = 全量；1 = 主题行紧凑；2 = 紧凑 + 组内上限；3 = 主题只剩名字 + 组内上限。 */
  level: number;
  /** level<3 时无上限。 */
  groupCap: number | null;
  /** 主题行的列集合，随 level 递减。 */
  columns: TopicColumnMode;
}

/** 头部指令段：规则句只从 `context/instructions.ts` 取，不再手写第二份（AGENTS.md:23）。 */
function renderHeader(): string[] {
  return [
    '# omem topics waiting for an update',
    '',
    'Each topic has one living document, and the topic is also the document name. Writing to an existing topic overwrites it (git keeps the previous version); do not invent a second name for the same subject.',
    'Two sections: `## Projects` lists sessions not yet distilled, grouped by project fingerprint; `## Topics` lists living documents. A project fingerprint is not a topic name.',
    '- Distill this list with `omem process` after `omem sync`. Do not absorb these sessions with `save_memory`.',
    // F-05 冷启动引导：sync 只采原文、不产结论；没蒸馏就没有可搜的活文档。给 Agent 两个出口——
    // 原文检索立刻可用，蒸馏配置是可选档（默认关），不推翻上面「save_memory 只记显式」的口径。
    '- These sessions stay invisible to living-document search until distilled: `omem sync` writes no conclusions. `omem search --sessions` finds raw text meanwhile; `omem process --setup` explains the optional model setup (off by default).',
    `- ${RULE_EVIDENCE}.`,
    '- Sessions are listed by bare `session_id`. Copies that share one `## user` fingerprint collapse to `(same-user-text: N)`; assistant answers may still differ.',
    '- Judged no-value? Record it with `omem skip <session-id>` so it leaves this list for good.',
    `- ${RULE_CONFIDENCE}.`,
    '',
  ];
}

function buildGuide(
  shape: RenderShape,
  topics: GuideTopic[],
  remaining: number,
  unassigned: GuideSessionRef[],
  existing: ExistingTopic[],
  totals?: { sessions: number; shownSessions: number },
): string {
  const lines = renderHeader();
  if (topics.length === 0 && unassigned.length === 0) {
    lines.push('No topics are waiting.');
    lines.push('');
    renderExistingTopics(lines, existing, shape.columns);
    return lines.join(NL);
  }
  // 折叠行 → 会话数：一行可以代表 N 份 same-user-text 副本，任何「多少个会话」的口径
  // 都必须按 copies 累加。上一版按行数计，2,000 会话时标记 435 而真实隐藏 526（少报 17%）。
  const refsOf = (refs: GuideSessionRef[]): number => refs.reduce((n, r) => n + (r.copies ?? 1), 0);
  const visibleOf = (refs: GuideSessionRef[]): GuideSessionRef[] =>
    shape.groupCap === null ? refs : refs.slice(0, shape.groupCap);

  // 头部只报「这一批真正渲染出来的会话数」，隐藏量单列——否则 `N session(s) shown` 与正文
  // 的 `…M hidden` 会互相打架（真实数据里 639 shown vs 30 hidden 就是这么来的）。
  let shownSessions = 0;
  let hiddenSessions = 0;
  for (const topic of topics) {
    const visible = visibleOf(topic.sessions);
    shownSessions += refsOf(visible);
    hiddenSessions += refsOf(topic.sessions.slice(visible.length));
  }
  if (topics.length > 0) {
    const hiddenNote = hiddenSessions > 0 ? ` · ${hiddenSessions} hidden by the size budget` : '';
    lines.push(`This batch: ${topics.length} group(s) / ${shownSessions} session(s) shown${hiddenNote}. `);
    const leftSessions = totals ? Math.max(0, totals.sessions - shownSessions) : remaining;
    lines.push(`${remaining} group(s) and ${leftSessions} session(s) still unabsorbed — `);
    lines.push('distill them with `omem process`; `omem sync` only collects and re-renders this list.');
    lines.push('');
    // A-6：两段。上面这段是「要干的活」（按项目分组），下面 `## Topics` 是「词表」（可复用的文档名）。
    // 旧版把两者平铺在同一个 `##` 层级里，Agent 于是把项目指纹当成主题名用。
    lines.push('## Projects');
    lines.push('');
    lines.push('Sessions waiting to be absorbed, grouped by project fingerprint. A project fingerprint is not a topic name.');
    lines.push('');
  }
  for (const topic of topics) {
    // 标题是 **project**，不是 topic（D1-B′）。旧版把两者混渲，Agent 于是拿项目名当主题名写入。
    // A-6：project 段与 topic 段拆开——`## Projects` 收「要干的活」，`## Topics` 收「词表」。
    lines.push(`### ${topic.project}`);
    if (topic.docTopic) {
      const others = (topic.otherTopics ?? []).filter((t) => t !== topic.docTopic);
      const more = others.length > 0
        ? ` · other living documents in this project: ${others.map((t) => BT + t + BT).join(', ')}`
        : '';
      lines.push(`- Current document: topic ${BT}${topic.docTopic}${BT}${topic.docTitle ? ` ${topic.docTitle}` : ''}${more}`);
    } else {
      lines.push('- Current document: none. The project name is not a topic — give these sessions a topic name when you save.');
    }
    lines.push('- Sessions not yet absorbed:');
    const visible = visibleOf(topic.sessions);
    for (const s of visible) {
      let note = '';
      try {
        if (statSync(s.path).size > LONG_BYTES) note = ' (long; read in parts)';
      } catch { /* 刚写入时读不到长度就略过 */ }
      const copies = s.copies && s.copies > 1 ? ` (same-user-text: ${s.copies})` : '';
      // v0.5.0 S1-b：只读标记。Agent 看到后自行判断，程序不替它 skip。
      const auto = s.automationSignals?.length
        ? ` (likely-automation: ${s.automationSignals.join(', ')})`
        : '';
      // 不再带绝对路径：它占旧体积 50.7%，而且会话正文要按 session_id 取（读取通道）。
      // 只列裸 session_id：采集器名不参与任何后续调用（readSessionsById 扫全部采集器目录），
      // 却要占 10B/行 ≈ 5.7KB/572 行——正是这点体积让预算护栏开始隐藏会话。
      lines.push(`  - ${BT}${s.sessionId}${BT}${note}${copies}${auto}`);
    }
    const hiddenRefs = topic.sessions.slice(visible.length);
    if (hiddenRefs.length > 0) {
      // 每组各自标记：数字按**会话数**计（折叠行不等于会话），行数只在两者不同时补一句。
      // 只说「…more」等于告诉 Agent「有东西你看不到但拿不到」，比不提示更糟。
      const hiddenCount = refsOf(hiddenRefs);
      const lineNote = hiddenCount !== hiddenRefs.length ? ` (${hiddenRefs.length} line(s))` : '';
      // 真出口：给出一条**真实被隐藏**的裸 id，走已存在的 session_id 读取通道。
      // 旧文案写 search_memory(topic="…")，那是文档检索、取不到会话原文，等于没有出口。
      const probe = hiddenRefs[0].sessionId;
      lines.push(`  - …${hiddenCount} session(s)${lineNote} hidden by the size budget. Read one now with search_memory(session_id="${probe}"); the rest return as this batch shrinks.`);
    }
    lines.push('');
  }
  if (unassigned.length > 0) {
    lines.push('## Unassigned sessions');
    lines.push('These have no project fingerprint. Name a topic when you save, and pass `session_id`.');
    const visibleUnassigned = visibleOf(unassigned);
    for (const s of visibleUnassigned) lines.push(`- ${BT}${s.sessionId}${BT}`);
    const hiddenUnassigned = unassigned.slice(visibleUnassigned.length);
    if (hiddenUnassigned.length > 0) {
      // 这一段同样受预算约束，因此同样必须留标记：真实数据里它曾「235 条只列 5 条、零标记」，
      // 那是本轮唯一连数字都没有的丢失点——比被标记的 30 份更糟。
      const hiddenCount = refsOf(hiddenUnassigned);
      const lineNote = hiddenCount !== hiddenUnassigned.length ? ` (${hiddenUnassigned.length} line(s))` : '';
      const probe = hiddenUnassigned[0].sessionId;
      lines.push(`- …${hiddenCount} session(s)${lineNote} hidden by the size budget. Read one now with search_memory(session_id="${probe}"); the rest return as this batch shrinks.`);
    }
    lines.push('');
  }
  renderExistingTopics(lines, existing, shape.columns);
  return lines.join(NL);
}

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * 渲染 PROCESS.md。
 *
 * 无损瘦身（beta.9 / T04）之后仍必须**有预算**：H3 的失败模式是「单组 478 行占全文 80%」，
 * 没有预算的渲染器在数据变化后一定会再长成不可读。降级阶梯固定三级，每级都保留头部：
 *   0. 全量（会话行无路径、topic 全列、规则句来自常量）
 *   1. 既有主题去掉 id 列
 *   2. 再加上组内会话上限，超出的每组输出一行 `hidden by the size budget`（含数字）
 * 第 2 级仍超预算时上限对半折半——**永不硬截字符串**（截半行会让下一轮解析失败）。
 */
export function renderGuide(
  topics: GuideTopic[],
  remaining: number,
  unassigned: GuideSessionRef[] = [],
  existing: ExistingTopic[] = [],
  totals?: { sessions: number; shownSessions: number },
  opts: GuideRenderOpts = {},
): string {
  const budget = opts.maxBytes && opts.maxBytes > 0 ? opts.maxBytes : GUIDE_MAX_BYTES;
  const full = (shape: RenderShape): string => buildGuide(shape, topics, remaining, unassigned, existing, totals);

  let shape: RenderShape = { level: 0, groupCap: null, columns: 'full' };
  let text = full(shape);

  // 第一级：主题行紧凑（丢 confidence · created，保留 id）
  if (byteLength(text) > budget) {
    shape = { level: 1, groupCap: null, columns: 'compact' };
    text = full(shape);
  }
  // 第二级：组内会话上限。用二分找「装得下的最大上限」——固定阶梯只降不升会白白浪费
  // 剩下的预算（实测里曾出现「还剩 9KB 却把 478 行的组砍到 200 行」）。
  if (byteLength(text) > budget) {
    const maxGroup = Math.max(1, ...topics.map((t) => t.sessions.length));
    const bisect = (columns: TopicColumnMode, level: number): { text: string; cap: number } | undefined => {
      let lo = 1;
      let hi = maxGroup;
      let best: { text: string; cap: number } | undefined;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = full({ level, groupCap: mid, columns });
        if (byteLength(candidate) <= budget) {
          best = { text: candidate, cap: mid };
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return best;
    };
    const compact = bisect('compact', 2);
    if (compact) {
      text = compact.text;
      shape = { level: 2, groupCap: compact.cap, columns: 'compact' };
    } else {
      // 第三级：主题只剩名字，仍然尽量多留会话行；连每组 1 行都装不下时头部也永不删。
      const names = bisect('names', 3);
      if (names) {
        text = names.text;
        shape = { level: 3, groupCap: names.cap, columns: 'names' };
      } else {
        shape = { level: 3, groupCap: 1, columns: 'names' };
        text = full(shape);
      }
    }
  }
  const rendered = { level: shape.level, groupCap: shape.groupCap, bytes: byteLength(text) };
  if (shape.level > 0) opts.onDegrade?.(rendered);
  opts.onRendered?.(rendered);
  return text;
}

export function writeProcessGuide(home: string, text: string): string {
  const path = files.processGuide(home);
  atomicWrite(path, text);
  return path;
}

/**
 * 计算 PROCESS.md 的正文与计数，不落盘。`refreshProcessGuide` 与采集/加工路径共用它，
 * 保证两边渲染出的清单逐字相同（含降级留痕）。
 */
export function buildProcessGuide(
  home: string,
  index: OmemIndex,
  config?: OmemConfig,
  opts: { recordDegradation?: boolean } = {},
): { text: string; counts: { topics: number; unassigned: number; sessions: number; shownSessions: number } } {
  const [topics, remaining, unassigned, counts] = pendingTopics(home, index, config);
  const text = renderGuide(topics, remaining, unassigned, collectExistingTopics(home), {
    sessions: counts.sessions,
    shownSessions: counts.shownSessions,
  }, {
    // 降级必须留痕，但只记「级别变了」：清单长期顶在预算上时，逐轮一条会把日志变成
    // 心跳，真正需要看见的那一次反而被淹掉（见 process/degrade-log.ts）。
    // dry-run 不落任何状态：否则「预演」会顺手把下一次真实运行的日志压掉。
    onRendered: opts.recordDegradation === false ? undefined : (info) => noteDegradation(home, info),
  });
  return { text, counts };
}

/**
 * 重算并重写 PROCESS.md。
 *
 * 为什么需要单独的入口：PROCESS.md 是「还没被吸收的会话」的清单。Agent 通过
 * save_memory 吸收一个会话后，清单必须立刻少一条——否则 Agent 下次读到的还是
 * 旧清单，会重复处理已吸收的会话。而 save_memory 走的是 MCP，不经过
 * omem sync，所以清单原本只在采集路径上重算（2026-10-26 审计发现的缺口）。
 *
 * 本函数放在 guide.ts 而不是 pipeline.ts：core/commit.ts 要在写入成功后调用它，
 * 而 pipeline.ts 依赖 core，会成环。guide.ts 不依赖 core/commit.ts，安全。
 */
export function refreshProcessGuide(home: string, index: OmemIndex, config?: OmemConfig): string {
  return writeProcessGuide(home, buildProcessGuide(home, index, config).text);
}

/**
 * 两个派生视图的唯一刷新入口（S2）。
 *
 * 为什么必须只有一个：`redact` 与 MCP catch-up 此前各自只重建一半，结果就是
 * 「文档没了但待办没回来」——视图之间对同一事实给出两种陈述。把重建收在这里，
 * 调用方只需说明「哪一半要刷」，不再各自记两条调用顺序。
 *
 * `index` / `guide` 都默认 true；`false` 只给"我刚刚已经算过一次"的调用方用
 * （例如 pipeline 已经把计数渲染进 report）。
 */
export function refreshViews(
  home: string,
  index: OmemIndex,
  config?: OmemConfig,
  opts: { index?: boolean; guide?: boolean } = {},
): void {
  if (opts.index !== false) generateMemoryIndex(home, index);
  if (opts.guide !== false) refreshProcessGuide(home, index, config);
}

type EntryLoc = ReturnType<typeof listEntries>[number];

function createdOf(loc: EntryLoc): string {
  return loc.entry.fm.created ?? '';
}

/** 一组可能同时存在几份活文档（一个项目可以拆成多个 topic），最新那份作为默认「先更新这一份」。 */
function fillDocSlot(topic: GuideTopic, docs: EntryLoc[]): void {
  const sorted = [...docs].sort((a, b) => (createdOf(a) < createdOf(b) ? 1 : -1));
  const newest = sorted[0];
  if (!newest) return;
  topic.docTopic = newest.entry.fm.topic;
  topic.docTitle = deriveTitle(newest.entry.body);
  topic.otherTopics = sorted.slice(1).map((d) => d.entry.fm.topic);
}

export function pendingTopics(
  home: string,
  index: OmemIndex,
  config?: OmemConfig,
): [GuideTopic[], number, GuideSessionRef[], { topics: number; unassigned: number; sessions: number; shownSessions: number }] {
  const absorbed = absorbedSessionIds(home);
  const skipped = skippedSessionIds(home);
  const batch = Math.max(1, config?.process.guide_batch ?? BATCH);
  // 曾经这里维护一个「已吸收指纹集」，用 `user_hash` 代替账本判待办。
  // 2026-10-28 证伪：吸收兄弟组的 1 份，同指纹的其余 N−1 份一起退出待办，
  // 而它们的 assistant 段各不相同（25/26 组实质不同）→ 最多 24 份独立结论
  // 从未被读取就被标记为已处理。**账本只能用 session_id 记账**：
  // 指纹只用于显示层折叠（下面的 seenHashByGroup），不用于判「处理过没有」。
  const active = listEntries(home).filter((l) => l.entry.fm.status === 'active');
  // 反查表：会话 → 它产出的活文档。
  const docBySession = new Map<string, EntryLoc>();
  const remember = (key: string | undefined, loc: EntryLoc): void => {
    if (!key) return;
    const prev = docBySession.get(key);
    if (!prev || createdOf(loc) > createdOf(prev)) docBySession.set(key, loc);
  };
  // 主路径：活文档的 project 字段就是会话分组用的 project_fp。
  // 分组名与文档的 project 是同一个命名空间，直接按它匹配即可——不必绕道会话。
  // 真实库实测：26 份活文档里 25 份带 project 字段。
  const docsByProject = new Map<string, Map<string, EntryLoc>>();
  for (const loc of active) {
    remember(loc.entry.fm.session_id, loc);
    for (const sid of loc.entry.fm.source_sessions) remember(sid, loc);
    const project = loc.entry.fm.project;
    if (!project) continue;
    let docs = docsByProject.get(project);
    if (!docs) docsByProject.set(project, (docs = new Map()));
    docs.set(loc.entry.fm.topic, loc);
  }

  // user 段指纹按路径缓存（mtime 失效）；一轮渲染约千次 stat，重读只发生在文件变化后。
  // v0.5.0 S1-b：同一份 body 顺带算自动化信号，避免为打标再读一遍全部会话。
  const uhCache = new Map<string, { mtime: number; hash: string; body: string }>();
  const sessionInfoOf = (path: string): { hash: string; body: string } => {
    try {
      const st = statSync(path);
      const cached = uhCache.get(path);
      if (cached && cached.mtime === st.mtimeMs) return { hash: cached.hash, body: cached.body };
      const stored = readStoredSession(path);
      const hash = stored ? (stored.userHash ?? sessionUserHash(stored.body)) : '';
      const body = stored?.body ?? '';
      uhCache.set(path, { mtime: st.mtimeMs, hash, body });
      return { hash, body };
    } catch {
      return { hash: '', body: '' };
    }
  };
  const userHashOf = (path: string): string => sessionInfoOf(path).hash;

  // 只对「本轮待办」会话建 corpus：已吸收/skip 的不参与统计，也不该被标。
  const pendingRecords = index.listSessions().filter((rec) => {
    const { sessionId } = splitSessionKey(rec.session_id);
    return !absorbed.has(sessionId) && !absorbed.has(rec.session_id)
      && !skipped.has(sessionId) && !skipped.has(rec.session_id);
  });
  const corpus = buildAutomationCorpus(pendingRecords.map((rec) => {
    const info = sessionInfoOf(rec.path);
    return { body: info.body, started: rec.last_ts };
  }));
  const automationOf = (rec: { path: string; msg_count: number }): string[] => {
    const info = sessionInfoOf(rec.path);
    if (!info.body) return [];
    const verdict = classifySession(rec.msg_count, info.body, corpus);
    return verdict.likelyAutomation ? verdict.signals : [];
  };
  // 判定依据写 logs（只读可观测），不写 skip 台账、不改任何文件。
  const marked: { sessionId: string; signals: string[] }[] = [];

  const byTopic = new Map<string, GuideTopic>();
  // 片段级去重：同组内同指纹的会话合并为一行 ref（copies 递增），不再逐条列出。
  const seenHashByGroup = new Map<string, Map<string, GuideSessionRef>>();
  const groupDocs = new Map<string, Map<string, EntryLoc>>();
  const unassigned: GuideSessionRef[] = [];
  const unassignedSeen = new Map<string, GuideSessionRef>();
  let pendingSessionCount = 0;

  for (const rec of index.listSessions()) {
    const { agent, sessionId } = splitSessionKey(rec.session_id);
    const project = rec.project_fp || 'unknown';
    // S3：队列说「已加工」的会话也算处理过。判据与 `materializeQueue` 共用 `classifySession`，
    // 不再只看「有没有文档引用」——那会让「加工完成但没记引用」的会话永久挂在待办里。
    const handled = absorbed.has(sessionId) || absorbed.has(rec.session_id)
      || skipped.has(sessionId) || skipped.has(rec.session_id)
      || classifyQueueSession(rec).verdict === 'done';
    const uh = handled ? '' : userHashOf(rec.path);
    // 待办判据：会话被某份文档引用、被 skip，或队列已判定加工完成（api_state ok 且哈希/版本对得上）。
    // 第三条必须与 `materializeQueue` 同口径，否则「加工完成但没记引用」会永久挂在待办里。
    const isPending = !handled;
    if (!isPending) {
      // 已处理（吸收 / skip / 同片段已吸收）的会话不再是待办，但它可能是这一组与现实文档的连线：
      // 优先看文档自己的 project 字段，缺失时才靠会话反查。
      const byProject = docsByProject.get(project);
      if (byProject && byProject.size > 0) {
        let docs = groupDocs.get(project);
        if (!docs) groupDocs.set(project, (docs = new Map()));
        for (const [id, loc] of byProject) docs.set(id, loc);
      } else {
        const doc = docBySession.get(sessionId) ?? docBySession.get(rec.session_id);
        if (doc && project !== 'unknown') {
          let docs = groupDocs.get(project);
          if (!docs) groupDocs.set(project, (docs = new Map()));
          docs.set(doc.entry.fm.topic, doc);
        }
      }
      continue;
    }
    pendingSessionCount++;
    const signals = automationOf(rec);
    if (signals.length > 0) marked.push({ sessionId, signals });
    const ref: GuideSessionRef = {
      path: rec.path,
      sessionId,
      agent: rec.agent || agent,
      copies: 1,
      ...(signals.length > 0 ? { automationSignals: signals } : {}),
    };
    if (!project || project === 'unknown') {
      const prev = uh ? unassignedSeen.get(uh) : undefined;
      if (prev) {
        prev.copies = (prev.copies ?? 1) + 1;
      } else {
        if (uh) unassignedSeen.set(uh, ref);
        unassigned.push(ref);
      }
      continue;
    }
    let topic = byTopic.get(project);
    if (!topic) {
      topic = {
        project,
        docTopic: undefined,
        docTitle: undefined,
        sessions: [],
      };
      byTopic.set(project, topic);
    }
    if (!topic.lastTs || rec.last_ts > topic.lastTs) topic.lastTs = rec.last_ts;
    if (uh) {
      let seen = seenHashByGroup.get(project);
      if (!seen) seenHashByGroup.set(project, (seen = new Map()));
      const prev = seen.get(uh);
      if (prev) {
        // 同一段内容重复落盘：并进代表行，PROCESS.md 不再逐条列出。
        prev.copies = (prev.copies ?? 1) + 1;
        continue;
      }
      seen.set(uh, ref);
    }
    topic.sessions.push(ref);
  }
  // 分两趟：先收齐全组的连线，再回填文档，避免受 listSessions() 的会话顺序影响。
  for (const [project, topic] of byTopic) {
    // 优先用 project 直接命中的文档集合；没有才用会话反查的结果。
    const docs = docsByProject.get(project) ?? groupDocs.get(project);
    if (docs) fillDocSlot(topic, [...docs.values()]);
  }
  const all = [...byTopic.values()].filter((t) => t.sessions.length > 0);
  // 大组先进窗口：未吸收会话数降序，其次按组内最近活跃时间。
  // 旧行为按 listSessions() 自然序 slice(0, 5)，566 会话的大组永远露不了面。
  all.sort((a, b) => (b.sessions.length - a.sessions.length)
    || (b.lastTs || '').localeCompare(a.lastTs || ''));
  const shown = all.slice(0, batch);
  const shownSessions = shown.reduce(
    (n, t) => n + t.sessions.reduce((m, s) => m + (s.copies ?? 1), 0),
    0,
  );
  // 只读可观测：判定依据落 logs/，供人复核后再显式 `omem skip`。绝不写 skip 台账。
  if (marked.length > 0) {
    appendLog(home, 'automation-mark', { count: marked.length, items: marked.slice(0, 50) });
  }
  return [
    shown,
    Math.max(0, all.length - batch),
    // 不再在这里 slice(0, batch)：截断发生在渲染层（能用预算算式解释、且必然留标记）。
    unassigned,
    {
      topics: all.length,
      unassigned: unassigned.reduce((n, s) => n + (s.copies ?? 1), 0),
      sessions: pendingSessionCount,
      shownSessions,
    },
  ];
}

/** 已写进任一结论的 session_id 或 source_sessions，不再进入待吸收列表。 */
export function absorbedSessionIds(home: string): Set<string> {
  const ids = new Set<string>();
  for (const loc of listEntries(home, { includeArchived: true })) {
    const fm = loc.entry.fm;
    if (fm.session_id) ids.add(fm.session_id);
    for (const id of fm.source_sessions) ids.add(id);
  }
  return ids;
}

/** 两个视图之间的集合差异（S2 的体检口径）。 */
export interface ViewDrift {
  /** 文档引用了、磁盘上却没有的 session id：引用悬空。 */
  dangling: string[];
  /** 队列判定加工完成、却没有任何文档引用的会话：加工完成但没记账。 */
  unaccounted: string[];
}

/**
 * 视图一致性：比较「文档引用的会话」与「磁盘上的会话」，不比时间戳。
 *
 * 为什么不用 mtime：删掉一份较旧的文档时，`knowledge/` 的最大 mtime 可能一点没变，
 * 时间戳比较会漏判（S2 评审指出的）。集合比较的判据与视图渲染用的是同一批函数，
 * 不会出现"体检通过、渲染却不同"的第三种口径。
 */
export function viewDrift(home: string, index: OmemIndex): ViewDrift {
  const referenced = absorbedSessionIds(home);
  const skipped = skippedSessionIds(home);
  const live = new Set<string>();
  for (const rec of index.listSessions()) {
    live.add(rec.session_id);
    live.add(splitSessionKey(rec.session_id).sessionId);
  }
  const dangling = [...referenced].filter((id) => !live.has(id)).sort();

  const unaccounted: string[] = [];
  const seen = new Set<string>();
  for (const rec of index.listSessions()) {
    const { sessionId } = splitSessionKey(rec.session_id);
    if (seen.has(sessionId)) continue;
    seen.add(sessionId);
    if (referenced.has(sessionId) || referenced.has(rec.session_id)) continue;
    if (skipped.has(sessionId) || skipped.has(rec.session_id)) continue;
    if (classifyQueueSession(rec).verdict !== 'done') continue;
    unaccounted.push(sessionId);
  }
  return { dangling, unaccounted: unaccounted.sort() };
}

export { BATCH as GUIDE_BATCH };
