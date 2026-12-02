// 统一写入（改进计划 P0-2）：add / save_memory / pipeline 的唯一提交点。
// 顺序：脱敏 → work 代码密度 → content-hash 去重 → 落盘 → upsert → 可选刷新热层 → 日志。
// force 只跳过代码密度；脱敏与去重不跳过。refreshIndex 默认 true，批量加工传 false。
import type { OmemConfig } from './config.js';
import type { EntryRow, OmemIndex } from './index.js';
import type { Entry, EntrySource, EntryStatus, Frontmatter, MemoryType, Profile } from './entry.js';
import { isNearDupTopic, mergeEvidence, newFrontmatter, normalizeDomain, normalizeTopic } from './entry.js';
import { existsSync, readFileSync, rmSync } from 'node:fs';

import { findByTopic, writeEntry } from './store.js';
import { contentHash, sha256hex } from './util.js';
import { redactSecrets } from './redact.js';
import { currentProfile, isCodeHeavy } from './profile.js';
import { generateMemoryIndex } from './lifecycle.js';
import { appendLog } from './log.js';
import { inferDomain } from '../process/rules.js';
import { refreshProcessGuide } from '../process/guide.js';
import { commitLocal } from '../sync/git.js';
import { runSnapshot } from './snapshot.js';

export interface CommitInput {
  content: string;
  type: MemoryType;
  domain?: string;
  tags?: string[];
  project?: string;
  /**
   * 身份 = 文件名（D1-B′）。**必填**：每一条记忆都是一份 topic 文档，
   * 一次性记忆就是只被写过一次的 topic。
   */
  topic: string;
  session_id?: string;
  source_sessions?: string[];
  /** 证据锚定原文（文档 §7.2）：落盘保留原文，归一化只用于比对。 */
  evidence?: string[];
  source: EntrySource;
  confidence: number;
  profile?: Profile;
  /**
   * 正文超过 `process.max_content_chars` 时怎么办。
   *
   * **必填、无默认值**（beta.9 / T02）：上限规则必须只有一处裁决点，而三条写路径
   * （`save_memory` / `omem add` / pipeline）必须各自显式表态。靠 TypeScript 在编译期
   * 把调用点标红，比靠 code review 记住「这里也得加」可靠。
   *
   * 运行时对 `undefined` 仍按 `reject` 处理：类型挡住新代码，运行时兜住任何漏网调用方，
   * 且兜的方向是安全侧（拒绝写入，而不是产生半截事实）。
   */
  overCap: OverCap;
  /**
   * 显式授权把 archived / stale 主题恢复为 active（v0.3 决策 D4）。
   * 归档是用户的处置行为：Agent 因检索到旧会话而回写同一 topic，不得静默撤销它。
   * 未授权时 commitEntry 返回 `needs-reactivation`，不落盘、不提交、不进 warnings。
   */
  reactivate?: boolean;
  /**
   * D3：可选的乐观版本基线（`search_memory` 返回的 revision，即全文 sha256/32）。
   * 给出时写入前重新读盘比对；不一致返回 `stale-revision`，不落盘、不提交。
   * 这是 best-effort，读-比-写之间仍有 TOCTOU 窗口，不提供严格 CAS 保证。
   */
  expected_revision?: string;
  /**
   * 调用方类别。默认 'cli' 保持向后兼容。
   * 为什么需要：同一句冲突提示要按调用方生成——MCP 侧没有 `--force` 参数，
   * 也没有命令行，把 CLI 语法塞进去等于给 Agent 一条执行不了的指令。
   */
  caller?: 'mcp' | 'cli';
}

export interface CommitOpts {
  dryRun?: boolean;
  /** 默认 true。pipeline 传 false，整次 run 结束再刷一次热层。 */
  refreshIndex?: boolean;
  /**
   * 默认 true。写入成功后重算 PROCESS.md（待吸收会话清单）。
   * pipeline 批量加工时传 false——它自己在一轮结束时统一刷新一次。
   */
  refreshGuide?: boolean;
  /** 只跳过禁区关键词与代码密度。 */
  force?: boolean;
  /**
   * 调用方附加的审计字段，原样并入 commit 日志事件。
   * MCP 侧用它带出锚定归因（confidence / tags / session_found / anchors）——
   * 审计链路要能回答「这条当时锚没锚上」，光看落盘的 confidence 数值回答不了。
   */
  audit?: Record<string, unknown>;
}

export type CommitStatus = 'written' | 'deduped' | 'excluded' | 'redacted-empty' | 'needs-reactivation' | 'stale-revision';

/** 待显式授权的状态恢复：omem 只描述状态变化，不判断用户是否真的想恢复。 */
export interface ReactivationInfo {
  topic: string;
  from: Exclude<EntryStatus, 'active'>;
  to: 'active';
  location?: 'knowledge' | 'archive';
}

/** 覆盖既有活文档时的写入差异预览（S2）。只做展示，不参与任何写入裁决。 */
export interface WriteDiff {
  topic: string;
  previous: string;
  incoming: string;
  previousChars: number;
  incomingChars: number;
}

/**
 * D3：revision 就是 `index.hash` 的口径——整份 Markdown 全文的 sha256 前 32 位。
 * 复用既有口径，不造第三把 hash；`body_hash` 是归一化正文且只对大小写/标点不敏感，不能当版本。
 */
export const NO_REVISION = 'none';

export function fileRevision(content: string): string {
  return sha256hex(content).slice(0, 32);
}

/** 写入前重新读盘取当前 revision；文件不存在时返回 'none'。 */
export function readCurrentRevision(path?: string): string {
  if (!path || !existsSync(path)) return NO_REVISION;
  return fileRevision(readFileSync(path, 'utf8'));
}

export interface StaleRevisionInfo {
  topic: string;
  expected: string;
  current: string;
}

/**
 * 版本冲突回执的唯一渲染处（D3）。这是拒绝，走 CommitStatus，不进 warnings。
 * best-effort：读-比-写之间仍有 TOCTOU 窗口，本机制不提供严格 CAS 保证。
 */
export function staleRevisionNotice(info: StaleRevisionInfo, caller: 'cli' | 'mcp' = 'cli'): string[] {
  return [
    `Not written: topic "${info.topic}" changed since it was read (expected revision ${info.expected}, current ${info.current}).`,
    'Nothing was written and no commit was made; the current document is unchanged.',
    caller === 'mcp'
      ? 'Call search_memory again for the current revision, then resend with the updated expected_revision.'
      : 'Run omem search <query> --detail to read the current revision line, then retry with the updated --expected-revision.',
  ];
}

/** 预览长度：够看清覆盖掉的是什么，又不会把回执撑爆。 */
const WRITE_DIFF_PREVIEW = 160;

function buildWriteDiff(topic: string, previous: string, incoming: string): WriteDiff {
  const preview = (s: string): string => {
    const flat = s.replace(/\s+/g, ' ').trim();
    const chars = [...flat];
    return chars.length > WRITE_DIFF_PREVIEW ? `${chars.slice(0, WRITE_DIFF_PREVIEW).join('')}…` : flat;
  };
  return {
    topic,
    previous: preview(previous),
    incoming: preview(incoming),
    previousChars: [...previous].length,
    incomingChars: [...incoming].length,
  };
}

/**
 * 写入差异回执的**唯一**渲染处。口径在 commit.ts 算一次（与 metadataDrift 同一教训），
 * CLI 与 MCP 只差「重跑时怎么给参数」那半句。
 */
export function writeDiffNotice(diff: WriteDiff, caller: 'cli' | 'mcp' = 'cli'): string[] {
  return [
    `Existing content of "${diff.topic}" will be replaced (${diff.previousChars} → ${diff.incomingChars} characters).`,
    `Previous: "${diff.previous}"`,
    `Incoming: "${diff.incoming}"`,
    caller === 'mcp'
      ? 'If this replacement is not what you intended, resend with a narrower topic instead.'
      : 'If this replacement is not what you intended, re-run with a narrower --topic instead.',
  ];
}

/**
 * 超限策略：`reject`（默认语义，落 0 条 + 回执给出路）或 `truncate`（旧行为，只留给
 * CLI `--force` 这个显式逃生口）。
 */
export type OverCap = 'reject' | 'truncate';

/** 超限拒绝时回执要用的量化信息。数量、出路与「旧文档没动」三件事缺一不可。 */
export interface OverCapInfo {
  /** 实际字符数（code point）。 */
  chars: number;
  limit: number;
  /** 超出的字符数。 */
  overflow: number;
  /** 溢出片段预览：右侧会被丢掉的那一段（仅回执可见，不落盘）。 */
  preview: string;
  /** 该 topic 现在仍 active 的文档——它**没有被改动**，这是拒绝的全部价值。 */
  activeTopic?: string;
}

export interface CommitResult {
  status: CommitStatus;
  /** 身份 = 文件名（D1-B′）。写入或去重命中时给出。 */
  topic?: string;
  path?: string;
  redacted?: number;
  /** dry-run 且本应落盘时为 true；此时没有 id / path。 */
  dryRun?: boolean;
  reason?: string;
  /** 超限被拒时的量化信息（回执四段由 overCapNotice 统一渲染）。 */
  overCap?: OverCapInfo;
  /** `overCap:'truncate'` 真的截了：调用方必须把「尾巴丢了」说出来。 */
  truncated?: { chars: number; limit: number };
  /** 覆盖了既有活文档（而不是新建）。回执要能分清这两件事。 */
  updated?: boolean;
  /**
   * 非致命提醒：写入成功，但这件事值得让调用方知道（跨 topic 合并、近似 topic、
   * 误把项目分组名当主题）。不拒绝写入——拒绝会打断 Agent 的写回流程。
   */
  warnings?: string[];
  /**
   * 命中 content-hash 去重时，既有条目的元数据。
   * 调用方据此判断「请求的 topic/type 与既有文档是否不一致」——不一致时要能说出来，
   * 否则元数据被静默丢弃，响应还读起来像成功。
   *
   * `confidence` 带的是**落盘值**：去重意味着这次没有写入，所以这次算出来的分只是
   * 一个假设。回执报假设分会让调用方以为磁盘上是这个数（补分被守卫生效时尤其明显）。
   */
  existing?: { topic?: string; type: string; tags: string[]; confidence: number };
  /**
   * 去重命中但补了分（2026-11-02）：正文一字未改，只是这次带的证据锚上了，
   * 于是把 `confidence` 与证据链刷新回账本值。`applied:false` 只出现在 dry-run——
   * 数算出来了，文件没动。调用方必须把这件事说出来，否则回执「什么都没写」
   * 与磁盘被改过的事实对不上。
   */
  rescored?: { from: number; to: number; applied: boolean };
  /**
   * 去重命中但补记了会话引用（S3）：正文、分数、证据都没动，只是把这次运行的
   * `session_id` 追加进 `source_sessions`，好让队列与 PROCESS.md 用同一份账。
   * 只在自动抽取路径（`source: 'llm'`）出现；`save_memory` 仍回「什么都没写」。
   */
  referenced?: { session_id: string; applied: boolean };
  /**
   * 覆写后分数低于原值。当前层换成了这次的引文（可以是 0 条），历史链不再抬分。
   * 只报告，不改变写入。`quotes` 是这次留下的 `evidence_current` 条数。
   */
  scoreDropped?: { from: number; to: number; quotes: number };
  /** 目标主题是 archived/stale 且未显式授权恢复：本次写入被拒绝，不落盘、不提交。 */
  reactivation?: ReactivationInfo;
  /** 本次写入确实把 archived/stale 文档恢复为 active（已授权）。 */
  reactivated?: { from: ReactivationInfo['from']; to: 'active' };
  /** 覆盖既有活文档时的 previous/incoming 预览（S2）。新建与去重命中时为 undefined。 */
  diff?: WriteDiff;
  /** expected_revision 与当前磁盘不一致：本次写入被拒绝，不落盘、不提交。 */
  staleRevision?: StaleRevisionInfo;
}

/**
 * 请求的元数据与既有（去重命中的）文档之间的差异，供 CLI 与 MCP 共用。
 * 两边各自手写一遍比对逻辑必然漂移（同一处此前就漏了 tags），所以口径收在这里：
 * 返回人类可读的差异片段，调用方只负责按自己的受众拼句子。
 */
export function metadataDrift(
  existing: CommitResult['existing'],
  requested: { topic?: string; type?: string; tags?: string[] },
): string[] {
  if (!existing) return [];
  const diffs: string[] = [];
  const wantedTopic = requested.topic?.trim() ? normalizeTopic(requested.topic) : undefined;
  if (wantedTopic && wantedTopic !== existing.topic) {
    diffs.push(`topic "${wantedTopic}" vs stored ${existing.topic ? `"${existing.topic}"` : 'none'}`);
  }
  if (requested.type && existing.type !== requested.type) {
    diffs.push(`type "${requested.type}" vs stored "${existing.type}"`);
  }
  const wantedTags = (requested.tags ?? []).map((s) => String(s).trim()).filter(Boolean);
  if (wantedTags.length > 0) {
    const stored = new Set(existing.tags);
    const missing = wantedTags.filter((t) => !stored.has(t));
    if (missing.length > 0) diffs.push(`tags [${missing.join(', ')}] not on the stored entry`);
  }
  return diffs;
}

/**
 * 覆写降分回执的唯一渲染处。CLI 与 MCP 共用，避免一边漏说当前层。
 */
export function scoreDropNotice(r: NonNullable<CommitResult['scoreDropped']>): string {
  const range = `from ${r.from.toFixed(2)} to ${r.to.toFixed(2)}`;
  const layer = r.quotes === 0
    ? 'evidence_current is now empty, so historical quotes no longer raise the score'
    : `evidence_current was replaced by ${r.quotes} quote(s) from this write; historical quotes no longer raise the score`;
  return `Confidence lowered ${range}: ${layer}.`;
}

/**
 * 补分回执的唯一渲染处（CLI 与 MCP 共用）。理由与 `metadataDrift` 相同：
 * 同一句「分数被补上了」各写一遍，必然一边先报旧分一边先报新分。
 */
export function rescoreNotice(r: NonNullable<CommitResult['rescored']>): string {
  const range = `from ${r.from.toFixed(2)} to ${r.to.toFixed(2)}`;
  return r.applied
    ? `Confidence raised ${range}: the quotes now anchor. The body was not rewritten — only the frontmatter (confidence, evidence_current, evidence, source sessions) was refreshed.`
    : `Confidence would be raised ${range}: the quotes now anchor. Dry-run wrote nothing.`;
}

/**
 * 归档 / 冷却主题恢复回执的**唯一**渲染处（v0.3 D4）。
 * 与 overCapNotice 同构：口径在 commit.ts 算一次，CLI 与 MCP 只差「你能做什么」那半句。
 * 这是拒绝，因此走 CommitStatus，绝不进 warnings（AGENTS.md:28）。
 */
export function reactivationNotice(info: ReactivationInfo, caller: 'cli' | 'mcp' = 'cli'): string[] {
  const move = info.location === 'archive' ? ' and move the file back to knowledge/' : '';
  return [
    `Not written: topic "${info.topic}" is ${info.from}; writing to it would restore it to active${move}.`,
    `Nothing was written; the ${info.from} document is unchanged and no commit was made.`,
    caller === 'mcp'
      ? 'To proceed, resend the same call with `reactivate: true` — only when the user wants this memory back in active use.'
      : 'To proceed, re-run with --reactivate — only when the user wants this memory back in active use.',
  ];
}

/** 已经发生的恢复：写入成功后回执要说清状态变化，而不是静默复活。 */
export function reactivatedNotice(info: NonNullable<CommitResult['reactivated']>, topic: string): string {
  return `Reactivated: "${topic}" moved from ${info.from} to active. The user's earlier archived/cooled decision has been superseded by this explicit write.`;
}

/**
 * 自动提交的结果（beta.9 / T05 / R3）。
 *
 * `off` = 用户关掉了（配置）；`skipped` = 想提交但没能提交（非 git 仓、无改动、身份缺失）。
 * 两者都要能进回执，但都**不改变写入的成败**——记忆已经落盘了。
 */
export interface VcsResult {
  status: 'committed' | 'skipped' | 'off';
  sha?: string;
  reason?: string;
  /** 提交后工作区里仍然脏的路径（不是本次写过的）。空 = 干净。 */
  residue?: string[];
}

/**
 * 写入路径的自动提交。一次工具调用 / 一次 add 结束时调一次，不是每个文件调一次。
 *
 * 为什么不是每个文件提交一次：`save_memory` 一次调用可能落 3 个文件（新文档 + 旧版
 * supersede + PROCESS.md 重算），分成 3 笔提交会把「一次写入」这件事拆成无法回溯的三步。
 *
 * 非 git 仓库：静默跳过（不抛、不写 stdout），由调用方在回执里说一句。
 */
export function autoCommit(home: string, config: OmemConfig, message: string, paths: string[] = []): VcsResult {
  if (config.process.auto_commit !== 'session') return { status: 'off' };
  const r = commitLocal(home, message, paths);
  if (r.committed) return { status: 'committed', sha: r.sha, residue: r.residue ?? [] };
  appendLog(home, 'commit', { status: 'vcs-skipped', reason: r.reason, paths: paths.length });
  return { status: 'skipped', reason: r.reason, residue: r.residue ?? [] };
}

/** 自动提交结果的一句话回执。CLI 与 MCP 只差「你能做什么」那半句。 */
export function vcsNotice(vcs: VcsResult, caller: 'cli' | 'mcp' = 'cli'): string {
  if (vcs.status === 'committed') {
    const left = vcs.residue ?? [];
    const tail = left.length > 0
      ? ` ${left.length} path(s) outside this write are still uncommitted: ${left.slice(0, 3).join(', ')}${left.length > 3 ? ' …' : ''}.`
      : ' Working tree is clean.';
    return `Version control: committed${vcs.sha ? ` as ${vcs.sha}` : ''} (one commit per write).${tail}`;
  }
  if (vcs.status === 'off') return 'Version control: auto_commit is off; nothing was committed.';
  const why = vcs.reason ?? 'unknown reason';
  return caller === 'mcp'
    ? `Version control: nothing committed (${why}). The entry is on disk but has no version history yet — ask the user to run omem backup, or to init the data repo.`
    : `Version control: nothing committed (${why}). Run omem backup to create history, or omem init to create the data repo.`;
}

/** 脱敏后只剩下供应商前缀和占位符，视为整条都是密钥。 */
export function isRedactionShell(text: string): boolean {
  const core = text
    .replace(/sk-ant-|sk-|AKIA|PEM|gh\*_|jwt/gi, '')
    .replace(/\*+REDACTED\*+/gi, '')
    .replace(/[\s\-→*]/g, '');
  return core.length === 0;
}

function logOutcome(home: string, status: CommitStatus, extra: Record<string, unknown>): void {
  appendLog(home, 'commit', { status, ...extra });
}

/** 溢出片段预览的长度上限：够看清「丢的是什么」，又不至于把回执撑爆。 */
const OVERFLOW_PREVIEW_CHARS = 90;

/**
 * 超限回执的**唯一**渲染处（beta.9 / T02）。
 *
 * 为什么放在 commit.ts 而不是各调用方自己拼：同一句话在 CLI 与 MCP 各手写一遍，
 * 必然一边先说「字数」一边先说「出口」，两句就漂了（`metadataDrift` 是同一教训）。
 * 这里只做 caller 分支（MCP 没有 `--force` 这种命令行语法），不做语义分支。
 *
 * 四段结构固定：超限量 / 旧文档没被动过 / 溢出片段预览 / 两个出口。
 * 缺任何一段，「拒绝」就退化成「写不进」——那正是 PM 唯一坚持的东西。
 */
export function overCapNotice(info: OverCapInfo, caller: 'cli' | 'mcp' = 'cli'): string[] {
  const { chars, limit, overflow } = info;
  const lines = [
    `Not written: content is ${chars.toLocaleString('en-US')} characters, over the ${limit.toLocaleString('en-US')} limit by ${overflow.toLocaleString('en-US')}.`,
  ];
  lines.push(info.activeTopic
    ? `Nothing was written; "${info.activeTopic}" is still active and unchanged.`
    : 'Nothing was written; no existing document was touched.');
  if (info.preview) {
    lines.push(`Over-cap preview (not written): "${info.preview}${overflow > [...info.preview].length ? '…' : ''}"`);
  }
  lines.push(caller === 'mcp'
    ? `Options: (a) tighten the body to under ${limit.toLocaleString('en-US')} characters and resend; (b) start a narrower topic for the new fact and pass it as \`topic\` (the current document stays as it is).`
    : `Options: (a) tighten the body to under ${limit.toLocaleString('en-US')} characters and re-run; (b) use --topic <narrower-name> for the new fact (the current document stays as it is). --force truncates instead, discarding the tail.`);
  return lines;
}

/** 溢出尾部预览：右侧是被 cap 挡掉的那一段（新事实通常在尾部）。 */
function overflowPreview(chars: string[], limit: number): string {
  return chars.slice(limit, limit + OVERFLOW_PREVIEW_CHARS).join('').replace(/\s+/g, ' ').trim();
}

/**
 * 重写 PROCESS.md。清单是派生物，刷不动不该让已经落盘的记忆变成失败——
 * 记忆已经写好了，丢掉它才是真的损失。所以这里吞掉异常，只记日志。
 */
function refreshGuide(home: string, index: OmemIndex, config?: OmemConfig): void {
  try {
    refreshProcessGuide(home, index, config);
  } catch (err) {
    appendLog(home, 'commit', { status: 'written', guide_refresh_failed: (err as Error).message });
  }
}

/** 补分的容差：与 `verifyConfidence` 同一口径——浮点大小不比字面相等。 */
const RESCORE_TOL = 0.005;

/** 阶梯标记。分数变了它们必须跟着变，否则 review 队列与分数各说一套。 */
const LADDER_TAGS = new Set(['ungrounded', 'pending-session']);

/**
 * 去重命中时的「补分」（2026-11-02 裁定）。
 *
 * 要解决的问题：会话通常在写入**之后**才被 `omem sync` 收进来，当时那条只能落
 * 0.35 `ungrounded`。正文没变，分数却过时了；而重发同样的正文会被 body_hash 去重
 * 挡回来——补采之后没有任何一条路能自愈（`omem verify` 只报告不改写）。
 *
 * 因此：同一条正文、同一个 topic、这次带的证据确实锚上了 → 只刷新 frontmatter
 * 的 `confidence` 与证据链，正文一字不动。
 *
 * 四个边界，每一条都是防「自己给自己涨分」：
 *   - topic 必须相同：写 A 不许动 B 的分。
 *   - 必须带 evidence：不带证据的单子算 `pending-session` 0.55，若允许它补分，
 *     一句「什么都不举」就能把 0.35 抬上去，举证纪律当场失效。
 *   - 只升不降：降分是 `omem verify` 报给人判断的事，不该是写入的副作用。
 *   - 人工过目过的（`confirmations > 0`）不碰：0.9 是人给的，机器不覆盖。
 *
 * 返回 null = 不满足条件，调用方按普通去重回执。
 */
function rescoreOnDedup(
  home: string,
  config: OmemConfig,
  index: OmemIndex,
  dup: EntryRow,
  topic: string,
  input: CommitInput,
  opts: CommitOpts,
  redacted: number | undefined,
): CommitResult | null {
  if (dup.topic !== topic || dup.status !== 'active') return null;
  if (dup.confirmations > 0) return null;
  const evidence = (input.evidence ?? []).map((e) => e.trim()).filter(Boolean);
  if (evidence.length === 0) return null;
  if (!(input.confidence > dup.confidence + RESCORE_TOL)) return null;

  const loc = findByTopic(home, dup.topic, { includeArchived: true });
  if (!loc) return null;
  const fm = loc.entry.fm;
  const from = fm.confidence;
  if (!(input.confidence > from + RESCORE_TOL)) return null;
  const rescored = { from, to: input.confidence, applied: !opts.dryRun };

  if (opts.dryRun) {
    return finish(home, {
      status: 'deduped',
      topic: dup.topic,
      redacted,
      reason: 'Content already exists; the score would be refreshed',
      rescored,
      existing: { topic: dup.topic, type: fm.type, tags: fm.tags, confidence: fm.confidence },
    }, input, opts);
  }

  fm.confidence = input.confidence;
  // 账本只复算 evidence_current。不换掉这一层的话，更高的分数会被旧引文判成偏高或偏低。
  fm.evidence_current = evidence;
  fm.evidence = mergeEvidence(evidence, [fm.evidence]);
  fm.source_sessions = collectSourceSessions(input, fm);
  if (!fm.session_id && input.session_id) fm.session_id = input.session_id;
  fm.tags = fm.tags.filter((t) => !LADDER_TAGS.has(t));
  const written = writeEntry(home, loc.entry);
  if (loc.path !== written.path) rmSync(loc.path, { force: true });
  index.upsert(loc.entry, written.path, written.content);
  if (opts.refreshIndex !== false) generateMemoryIndex(home, index);
  // 补分同样会改写 session_id / source_sessions，而 PROCESS.md 的待办判据正是这两个
  // 字段（guide.ts: absorbedSessionIds）。不重算的话，刚被吸收的会话会留在待办里，
  // Agent 下次读清单会重复处理——与 written 路径共用同一个吞异常的刷新函数。
  if (opts.refreshGuide !== false) refreshGuide(home, index, config);
  logOutcome(home, 'deduped', {
    topic: dup.topic,
    source: input.source,
    redacted: redacted ?? 0,
    reason: 'rescore',
    rescored: { from, to: input.confidence },
    ...opts.audit,
  });
  return {
    status: 'deduped',
    topic: dup.topic,
    path: written.path,
    redacted,
    rescored,
    existing: { topic: dup.topic, type: fm.type, tags: fm.tags, confidence: fm.confidence },
  };
}

/**
 * 去重命中时的「记一笔引用」（S3 A′）。
 *
 * 要解决的问题：`omem process` 处理完一条会话会写 `api_state: ok`，队列据此不再派发；
 * 而 PROCESS.md 的待办判据原本只认「有没有文档引用这条会话」。正文碰巧与既有文档相同时
 * （去重命中、又不到补分条件），两边都没有留下引用，于是这条会话**加工完成却永久挂在待办**。
 * 真实库实测 38 条已加工会话里有 2 条是这样。
 *
 * 边界：
 *   - 只服务 `source: 'llm'`。`save_memory` / `omem add` 的 manual 路径保持「什么都没写」——
 *     那条回执是 Agent 侧的承诺（`save-feedback` 测试钉着），不能因为这里方便就改掉。
 *   - 只动 `source_sessions`：正文、分数、证据、tags 一律不碰。
 *   - 已经有了就不重复写，返回 null 走普通去重回执。
 *
 * 返回 null = 不适用，调用方按普通去重回执。
 */
function referenceOnDedup(
  home: string,
  config: OmemConfig,
  index: OmemIndex,
  dup: EntryRow,
  input: CommitInput,
  opts: CommitOpts,
  redacted: number | undefined,
): CommitResult | null {
  if (input.source !== 'llm') return null;
  const sessionId = input.session_id?.trim();
  if (!sessionId) return null;

  const loc = findByTopic(home, dup.topic, { includeArchived: true });
  if (!loc) return null;
  const fm = loc.entry.fm;
  if (fm.session_id === sessionId || fm.source_sessions.includes(sessionId)) return null;

  const existing = { topic: dup.topic, type: fm.type, tags: fm.tags, confidence: fm.confidence };
  const referenced = { session_id: sessionId, applied: !opts.dryRun };
  if (opts.dryRun) {
    return finish(home, {
      status: 'deduped',
      topic: dup.topic,
      redacted,
      reason: 'Content already exists; the session reference would be recorded',
      referenced,
      existing,
    }, input, opts);
  }

  fm.source_sessions = collectSourceSessions(input, fm);
  const written = writeEntry(home, loc.entry);
  if (loc.path !== written.path) rmSync(loc.path, { force: true });
  index.upsert(loc.entry, written.path, written.content);
  if (opts.refreshIndex !== false) generateMemoryIndex(home, index);
  // 清单的待办判据读的正是 source_sessions，与补分路径同一套刷新语义。
  if (opts.refreshGuide !== false) refreshGuide(home, index, config);
  logOutcome(home, 'deduped', {
    topic: dup.topic,
    source: input.source,
    redacted: redacted ?? 0,
    reason: 'session-reference',
    session_id: sessionId,
    ...opts.audit,
  });
  return {
    status: 'deduped',
    topic: dup.topic,
    path: written.path,
    redacted,
    referenced,
    existing,
  };
}

export function commitEntry(
  home: string,
  config: OmemConfig,
  index: OmemIndex,
  input: CommitInput,
  opts: CommitOpts = {},
): CommitResult {
  const raw = input.content.trim();
  if (!raw) return finish(home, { status: 'excluded', reason: 'Content is empty' }, input, opts);

  const { text: redactedText, hits } = redactSecrets(raw);
  let text = redactedText;
  const redacted = hits > 0 ? hits : undefined;
  if (hits > 0 && isRedactionShell(text)) {
    return finish(home, { status: 'redacted-empty', redacted, reason: 'Entire entry is a secret; discarded' }, input, opts);
  }

  const profile = input.profile ?? currentProfile(config);
  if (!opts.force) {
    if (profile === 'work' && isCodeHeavy(text)) {
      return finish(home, { status: 'excluded', redacted, reason: 'Code-heavy entries excluded under work profile' }, input, opts);
    }
  }

  // 回执用的非致命提醒；cap 的截断分支在这里 push 第一条（见下）。
  const warnings: string[] = [];

  // ── 上限规则：唯一裁决点（beta.9 / T02） ──
  // 三条写路径（save_memory / omem add / pipeline）都过这里。
  // 位置在覆盖写入之前：拒绝时既有文档必须零改动——这是「拒绝」相对「截断」的全部价值。
  const topic = input.topic ? normalizeTopic(input.topic) : undefined;
  if (!topic) {
    return finish(home, {
      status: 'excluded',
      redacted,
      reason: 'A topic is required: every memory is a living document, and its name is the topic.',
    }, input, opts);
  }
  const activeRow = index.findActiveByTopic(topic);
  const capChars = [...text];
  const limit = Math.max(1, Math.floor(config.process.max_content_chars));
  const capMode: OverCap = input.overCap === 'truncate' ? 'truncate' : 'reject';
  let truncatedInfo: { chars: number; limit: number } | undefined;
  if (capChars.length > limit) {
    if (capMode === 'truncate') {
      // 旧行为，只留给 CLI `--force` 这个显式逃生口：回执必须说清尾巴丢了，
      // 并在 `logs/omem.log` 留一条审计（QA P1-6：只有一次性回执的话，过一周没人能区分
      // 「人为控制长度」与「被截断」。不加 frontmatter 字段、不加 tags——那些会改语义）。
      truncatedInfo = { chars: capChars.length, limit };
      text = capChars.slice(0, limit).join('') + '…';
      warnings.push(
        `Force-truncated: ${capChars.length - limit} character(s) were cut from the tail. `
        + 'Review the end of the body; this file is recorded as force-truncated in logs/omem.log.',
      );
    } else {
      return finish(home, {
        status: 'excluded',
        redacted,
        overCap: {
          chars: capChars.length,
          limit,
          overflow: capChars.length - limit,
          preview: overflowPreview(capChars, limit),
          activeTopic: activeRow?.topic,
        },
        reason: `Content is ${capChars.length} characters, over the ${limit} limit by ${capChars.length - limit}; nothing was written`,
      }, input, opts);
    }
  }

  // D1-B′：写入即覆盖同一份文件。既有文档存在时继承它的「痕迹」（会话、证据、创建时间），
  // 但置信度与过目时间由本次写入决定——信任不会因为「主题没变」而自动继承。
  const existingLoc = findByTopic(home, topic, { includeArchived: true });
  const existingFm = existingLoc?.entry.fm;

  // D4：归档 / 冷却是用户的处置行为，不能因为 Agent 回写同一 topic 就静默撤销。
  // 位置在 content-hash 去重之前：正文相同地命中一份归档文档时，去重不能替用户做出
  // 「恢复」的裁决，否则回执会把「没写入」说成 deduped。拒绝时零改动、零提交。
  const priorStatus = existingFm?.status;
  if (existingFm && priorStatus && priorStatus !== 'active' && !input.reactivate) {
    return finish(home, {
      status: 'needs-reactivation',
      topic,
      dryRun: opts.dryRun,
      reason: `Topic "${topic}" is ${priorStatus}; restoring it to active requires an explicit reactivate`,
      reactivation: {
        topic,
        from: priorStatus as ReactivationInfo['from'],
        to: 'active',
        location: existingLoc?.location,
      },
    }, input, opts);
  }
  const reactivated = existingFm && priorStatus && priorStatus !== 'active'
    ? { from: priorStatus as ReactivationInfo['from'], to: 'active' as const }
    : undefined;

  // D3：写前二次读盘比对。位置在**全部**提前返回与落盘动作之前（含去重 / 补分）：
  // 相同正文的重发同样要过版本校验，否则 dedup 会短路护栏、补分甚至会带着过期基线
  // 改写 frontmatter。dry_run 也检查，让预演能暴露版本漂移。
  // 保证边界：这只是把读-写窗口压到最小，**不是**跨进程锁，不承诺绝无 lost update。
  // 未给 expected_revision 时完全不检查（opt-in，保持既有写入路径不变）。
  if (input.expected_revision) {
    const current = readCurrentRevision(existingLoc?.path);
    if (current !== input.expected_revision) {
      return finish(home, {
        status: 'stale-revision',
        topic,
        dryRun: opts.dryRun,
        reason: `Revision mismatch on "${topic}": expected ${input.expected_revision}, found ${current}`,
        staleRevision: { topic, expected: input.expected_revision, current },
      }, input, opts);
    }
  }

  const dup = index.getByBodyHash(contentHash(text));
  // 同一 topic 的 archived / stale 文档不参与去重：它要么已被上面的 D4 拒绝，要么已被
  // 显式授权恢复。后者必须走 written 路径把 status 改回 active，而不是回一句 already exists。
  const dupIsOwnInactive = dup !== null && dup.status !== 'active' && dup.topic === topic;
  if (dup && !dupIsOwnInactive) {
    // 正文已经存在 ≠ 分数已经正确：会话常常在写入之后才被 `omem sync` 收进来。
    // 满足条件时补分（只改 frontmatter），否则退回平常的去重回执。
    const rescored = rescoreOnDedup(home, config, index, dup, topic, input, opts, redacted);
    if (rescored) return rescored;
    // 没补分也要留下「这条会话被谁消化了」的痕迹，否则队列（api_state）与清单（文档引用）
    // 会长期分叉——加工完成的会话永远挂在 PROCESS.md 待办里。
    const referenced = referenceOnDedup(home, config, index, dup, input, opts, redacted);
    if (referenced) return referenced;
    return finish(home, {
      status: 'deduped',
      topic: dup.topic,
      redacted,
      reason: 'Content already exists',
      // 去重命中时把既有元数据带回去：调用方要判断请求的 topic/type 是否与既有一致。
      existing: {
        topic: dup.topic,
        type: dup.type,
        tags: (dup.tags ?? '').split(/\s+/).filter(Boolean),
        confidence: dup.confidence,
      },
    }, input, opts);
  }

  // S2：差异只在 commit.ts 算一次，dry-run 与真实写入共用同一份数据。
  const diff = existingFm ? buildWriteDiff(topic, existingLoc!.entry.body, text) : undefined;

  // D5：主题级审阅策略（review.toml）已删除——「这个主题我信得过」不再折算成自动提分。
  // 置信度只由本次证据决定（M1），人工动作只剩过目/归档/冷却。

  // 只在新建主题时查近似：命中不拒绝（拒绝会让 Agent 卡住），而是提示可能应当并入既有主题。
  if (!existingFm && !activeRow) {
    const near = index.activeTopics().find((t) => isNearDupTopic(topic, t));
    if (near) {
      // 两个方向都要说清：只说「写进去」会把「本来就该是两个主题」的情况也诱导成合并。
      warnings.push(
        `Topic "${topic}" is close to existing "${near}". If they describe the same subject, write into "${near}" instead of starting a second living document; if they are different subjects, keep the new topic and ignore this warning.`,
      );
    }
  }

  const freshEvidence = (input.evidence ?? []).map((e) => e.trim()).filter(Boolean);
  const scoreDropped = existingFm && existingFm.confidence > input.confidence + RESCORE_TOL
    ? { from: existingFm.confidence, to: input.confidence, quotes: freshEvidence.length }
    : undefined;

  if (opts.dryRun) {
    return {
      status: 'written',
      redacted,
      dryRun: true,
      reason: 'dry-run',
      warnings,
      ...(truncatedInfo ? { truncated: truncatedInfo } : {}),
      ...(diff ? { diff } : {}),
      ...(scoreDropped ? { scoreDropped } : {}),
    };
  }
  const entry: Entry = {
    fm: newFrontmatter({
      topic,
      type: input.type,
      // domain 是 topic 的属性，不是本次正文的属性：覆盖时沿用既有 domain，
      // 否则同一主题会因为「这次内容看起来像代码」而搬到另一个目录，留下两份文件。
      domain: normalizeDomain(input.domain || existingFm?.domain || inferDomain(text)),
      profile,
      status: 'active',
      confidence: input.confidence,
      source: input.source,
      session_id: input.session_id,
      project: input.project,
      // created 沿用首次创建时间：路径不变，git 里的「第一笔」不该被这次覆盖重置。
      ...(existingFm?.created ? { created: existingFm.created } : {}),
      // 「人看过这个主题」是主题级事实，不是这次正文的属性：覆盖时保留过目记录，
      // 否则 `once` 策略会在每次更新后重新变回「未审」，人工介入退化成无限循环。
      ...(existingFm ? { confirmations: existingFm.confirmations, last_confirmed: existingFm.last_confirmed } : {}),
      source_sessions: collectSourceSessions(input, existingFm),
      // 历史链完整继承。evidence_current 只留本次引文，空数组也要落盘，避免回退成旧契约。
      evidence: mergeEvidence(freshEvidence, existingFm ? [existingFm.evidence] : []),
      evidence_current: freshEvidence,
      tags: input.tags ?? [],
    }),
    body: text,
  };
  // 覆盖既有活文档前打一个快照（A-3 / M2 护栏）：AI 整篇重写是本模型的主要风险，
  // git 是最终退路，但快照更便宜也更容易被人翻出来。打不出来不该让写失败——记忆已经准备好了。
  if (existingFm) {
    try {
      runSnapshot(home);
    } catch (err) {
      appendLog(home, 'commit', { status: 'snapshot-failed', topic, error: (err as Error).message });
    }
  }
  const written = writeEntry(home, entry);
  // 路径变了（归档主题被重写搬回 knowledge/，或 domain 显式改过）：删旧文件，
  // 否则同一 topic 会在磁盘上留下两份，"一个主题一份活文档"就不成立了。
  if (existingLoc && existingLoc.path !== written.path) rmSync(existingLoc.path, { force: true });
  index.upsert(entry, written.path, written.content);
  if (opts.refreshIndex !== false) generateMemoryIndex(home, index);
  // 吸收了会话就要把 PROCESS.md 里的待办减掉。save_memory 走 MCP，不经过
  // omem sync，清单原本只会在采集路径上重算——Agent 会读到已吸收的旧待办。
  if (opts.refreshGuide !== false) refreshGuide(home, index, config);
  logOutcome(home, 'written', {
    topic,
    updated: Boolean(existingFm),
    source: input.source,
    redacted: hits,
    ...(truncatedInfo ? { truncated: truncatedInfo } : {}),
    ...(reactivated ? { reactivated } : {}),
    ...opts.audit,
  });
  return {
    status: 'written',
    topic,
    path: written.path,
    redacted,
    updated: Boolean(existingFm),
    warnings,
    ...(truncatedInfo ? { truncated: truncatedInfo } : {}),
    ...(reactivated ? { reactivated } : {}),
    ...(diff ? { diff } : {}),
    ...(scoreDropped ? { scoreDropped } : {}),
  };
}

/**
 * 主题归一化已迁至 `core/entry.ts`（与 `normalizeDomain` 同处，二者共用一套字符政策）。
 * 这里保留重导出，调用方（MCP / pipeline / topic 命令）无需改路径。
 */
export { normalizeTopic } from './entry.js';

/**
 * frontmatter 里保留的会话 id 上限。长期活文档会累积几百个，frontmatter 跟着膨胀，
 * 每次 listEntries 解析都变慢。
 *
 * 取 200 而不是 50：`absorbedSessionIds()`（process/guide.ts）靠遍历 frontmatter 判断
 * 「这个会话是否已被吸收」，截断会让被截掉的 id 重新出现在 PROCESS.md 待办里。200 次更新
 * 才会触发的场景在现实中不存在，所以这个副作用是可控的；真触发时重跑 `omem sync` 会
 * 重新处理那几条会话，内容不丢，只是多一次加工成本。
 */
const MAX_SOURCE_SESSIONS = 200;

/** 新文档继承被取代文档的会话，并加上本次写回的会话。新的排在前面，超出上限先丢最旧的。 */
function collectSourceSessions(input: CommitInput, existing?: Frontmatter): string[] {
  const ids = new Set<string>();
  const add = (id?: string): void => {
    const v = id?.trim();
    if (v) ids.add(v);
  };
  add(input.session_id);
  for (const id of input.source_sessions ?? []) add(id);
  if (existing) {
    add(existing.session_id);
    for (const id of existing.source_sessions) add(id);
  }
  return [...ids].slice(0, MAX_SOURCE_SESSIONS);
}

function finish(home: string, result: CommitResult, input: CommitInput, opts: CommitOpts): CommitResult {
  if (!opts.dryRun) {
    logOutcome(home, result.status, { topic: result.topic, source: input.source, redacted: result.redacted ?? 0, reason: result.reason, ...opts.audit });
  }
  return result;
}
