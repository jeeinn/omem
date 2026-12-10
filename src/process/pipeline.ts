// 加工流水线：先把对话写入 sessions/，再按档位处理。
// 默认档 agent 只写原文和 PROCESS.md。规则抽取已移除，不再写入 knowledge。
// API 档结束时也重写 PROCESS.md（已吸收会话离开待办），但不把引导全文打到终端。
import type { OmemConfig, Tier } from '../core/config.js';
import type { OmemIndex } from '../core/index.js';
import { nowIso, parseSince, BackendUnavailableError } from '../core/util.js';
import { deriveTitle, isNearDupTopic } from '../core/entry.js';
import { generateMemoryIndex } from '../core/lifecycle.js';
import { appendLog } from '../core/log.js';
import { beginWriteJournal, endWriteJournal } from '../core/write-journal.js';
import { autoCommit, commitEntry } from '../core/commit.js';
import { scanSessions, type ScanResult } from '../collect/collector.js';
import { COLLECTOR_SPECS } from '../collect/registry.js';
import {
  prepareDialogue,
  readStoredSession,
  sessionKey,
  suggestSearchPhrases,
  splitSessionKey,
  updateSessionApiState,
  writeSessionFile,
} from '../collect/session-store.js';
import type { SessionDigest } from '../collect/types.js';
import { buildProcessGuide, writeProcessGuide } from './guide.js';
import {
  extractWithApi,
  resolveApiConfig,
  resolveModel,
  estimateTokens,
  endpointUnavailableError,
  ApiTransportError,
  ApiParseError,
  type DocItem,
} from './api.js';
import { materializeQueue, formatApiState, API_PROMPT_VERSION, type QueueItem } from './queue.js';
import { scoreApiDoc } from './score.js';
import { loadTopicSnapshot, type TopicSnapshot } from './topics.js';
import { normalizeTopic } from '../core/commit.js';

export interface RunOpts {
  since?: string; // '7d' | 'YYYY-MM-DD'
  sessionId?: string;
  /** 命令行显式传入的档位。缺省时不把 config 里的 rules 当成自动抽取。 */
  tier?: Tier;
  dryRun?: boolean;
  /** API 档 CLI 覆盖（§4）：--base / --model / --limit。 */
  apiBase?: string;
  apiModel?: string;
  apiLimit?: number;
  /** 只扫这些采集器。缺省扫 COLLECTOR_IDS 全部。 */
  collectors?: string[];
  /** TTY 进度。非 TTY 调用方传了也只是空操作（由 createRunProgress 决定）。 */
  onProgress?: (phase: string, done: number, total: number) => void;
  /**
   * v0.5.0 S2：由 `omem sync --watch-once` 使用。多轮扫描共用一个写台账，
   * 本轮不 begin/end、不提交；调用方在退出前合并成一次提交，避免 git 历史被切碎。
   */
  deferCommit?: boolean;
}

/** API 加工专用选项：不扫采集器，只 drain 待加工队列。 */
export type ApiProcessOpts = Pick<
  RunOpts,
  'since' | 'sessionId' | 'dryRun' | 'apiBase' | 'apiModel' | 'apiLimit' | 'onProgress'
>;

export interface RunReport {
  tier: Tier;
  sessions: number;
  skipped: number;
  messages: number;
  candidates: number;
  written: string[];
  deduped: number;
  redacted: number;
  excluded: number;
  notes: string[];
  /** API 档汇总（§3.9 分列计数）。 */
  failed?: number;
  parseFailed?: number;
  quarantined?: number;
  queuePending?: number;
  elapsedMs?: number;
  /** PROCESS.md 里还有会话的主题组数（不含本批截断）。 */
  waitingTopics?: number;
  waitingUnassigned?: number;
  /** 未吸收会话总数（含 unassigned、含同指纹副本）。 */
  waitingSessions?: number;
  /**
   * 本批「名字可能撞车」的提醒数（O1 阻塞、近似主题）。**不包含**跨项目撞名——
   * 那类结论没落盘，见 `skippedForeignTopic`。
   */
  duplicateTopics?: number;
  /**
   * 本批因「topic 属于别的项目」被丢掉的结论数。
   *
   * 与 `duplicateTopics` 分开：那个说「名字可能撞车，值得人看一眼」，这个说
   * 「内容确实没落盘」。混在一个数里，收尾提示会把用户指向 `omem review`，
   * 而 review 看不到被丢掉的正文。
   */
  skippedForeignTopic?: number;
  /**
   * 本批实际采集到的会话（id + agent + 消息数）。
   * 只给 `omem sync --verbose` 用：默认总结不列明细，但「到底采了哪几条」总得有个入口。
   */
  ingested?: { agent: string; session_id: string; messages: number; project_fp: string }[];
  /**
   * F-01：本批 user 段里可逐字 grep 命中的高频短语，最多 3 条。
   * 只用于 sync 结束的「试试搜这个」引导；不写盘、不进 MCP 结构。
   */
  suggestions?: string[];
}

/** 显式 --tier 优先。rules 已从产品路径移除，残留配置按 agent 处理。 */
export function resolveTier(config: OmemConfig, explicit?: Tier): { tier: Tier } {
  const requested = explicit ?? config.process.default_tier;
  return { tier: requested === 'rules' ? 'agent' : requested };
}

export function runPipeline(home: string, config: OmemConfig, index: OmemIndex, opts: RunOpts = {}): RunReport {
  const { tier } = resolveTier(config, opts.tier);
  const report = emptyReport(tier);
  if (!opts.dryRun && !opts.deferCommit) beginWriteJournal();
  const scan = scanHome(config, index, opts);
  report.skipped = scan.skipped;
  if (scan.excludedPaths > 0) {
    report.notes.push(`Skipped ${scan.excludedPaths} session file(s) matching [collect].exclude_paths`);
  }
  if (!noteMissingRoots(report, scan)) return report;
  ingest(home, index, scan.digests, opts.dryRun ?? false, report, opts.onProgress);
  publishGuide(home, index, config, opts.dryRun ?? false, report);
  finish(home, index, report, opts.dryRun ?? false);
  if (!opts.dryRun && !opts.deferCommit) commitRun(home, config, report);
  return report;
}

/**
 * 只 drain API 待加工队列（不扫采集器）。
 * `omem process` 与已弃用的 `sync --tier api` 薄包装共用此入口。
 */
export async function runApiProcess(
  home: string,
  config: OmemConfig,
  index: OmemIndex,
  opts: ApiProcessOpts = {},
): Promise<RunReport> {
  const report = emptyReport('api');
  if (!opts.dryRun) beginWriteJournal();
  // §6.2：策略/配置错误抛 UsageError（exit 1），不再用裸 Error
  const cfg = resolveApiConfig(config, process.env, {
    base: opts.apiBase,
    model: opts.apiModel,
    limit: opts.apiLimit,
  });

  const queue = materializeQueue(index, {
    since: opts.since,
    sessionId: opts.sessionId,
    limit: cfg.limit,
    promptVersion: API_PROMPT_VERSION,
  });
  report.queuePending = queue.pending;
  report.quarantined = queue.quarantined;
  // process 不采集：sessions 记本批队列条数（summary 仍要有量级）
  report.sessions = queue.items.length;

  for (const w of cfg.warnings) console.warn(`[api] warning: ${w}`);
  for (const n of cfg.notes) console.log(`[api] note: ${n}`);

  // §3.11：批量预估行——dry-run 也打印，给用户看量级的机会
  const estChars = queue.items.reduce((n, it) => n + readBodyChars(it.path), 0);
  const tokens = estimateTokens(estChars);
  console.log(
    `[api] batch: ${queue.items.length} sessions · ~${Math.round(tokens / 1000)}k tokens (rough estimate) · `
      + `base ${cfg.base} (${cfg.isLocal ? 'local' : 'non-local'}, ${cfg.keyWillSend ? 'key will be sent' : 'no key'})`,
  );
  if (!cfg.isLocal) {
    console.log('[api] note: session transcripts will leave this machine; secrets are redacted, business content is not.');
  }
  if (queue.requeuedByPrompt > 0) {
    console.log(`[api] pending ${queue.pending} (${queue.requeuedByPrompt} requeued by ${API_PROMPT_VERSION} upgrade)`);
  }

  // §3.8：dry-run 零网络调用、不改任何加工状态，到此为止
  if (opts.dryRun) {
    report.notes.push(`dry-run: ${queue.items.length} session(s) would be processed (${queue.overflow} overflow, ${queue.quarantined} quarantined)`);
    finish(home, index, report, true);
    return report;
  }

  // 模型：显式给了就用；否则探测一次 /v1/models（§3.3）
  const resolved = await resolveModel(cfg);
  for (const n of resolved.notes) console.log(`[api] note: ${n}`);

  const apiLog = (extra: Record<string, unknown>): void => {
    appendLog(home, 'api', { model: resolved.model, base: cfg.base, ...extra });
  };

  const total = queue.items.length;
  const startedAt = Date.now();
  let transportFails = 0;
  let failed = 0;
  let parseFailed = 0;
  let quarantinedNow = 0;
  let dupTopics = 0;
  let foreignSkipped = 0;
  let stop: BackendUnavailableError | undefined;

  const mark = (done: number): void => opts.onProgress?.('Processing', done, total);
  // 一批只扫一次磁盘。本批新写成的 topic 追加进这份列表，后面的会话看得见。
  const topics = loadTopicSnapshot(home);

  let fatal: unknown;
  try {
  for (let i = 0; i < queue.items.length; i++) {
    const item = queue.items[i];
    const t0 = Date.now();
    try {
      const body = readStoredSession(item.path)?.body ?? '';
      // §7.2 注入既有活文档：按会话的 project_fp 取该项目的 active 活文档（无 project 的会话为空）
      const view = catalogView(topics, item.project_fp);
      const { docs, notes } = await extractWithApi(
        {
          body,
          projectFp: item.project_fp,
          sessionId: item.sessionId,
          existingDocs: view.existingDocs,
          topicCatalog: view.topicCatalog,
          topicCatalogHidden: view.hidden,
        },
        cfg,
        resolved.model,
      );
      transportFails = 0;
      for (const n of notes) apiLog({ status: 'response_note', session: item.key, note: n });
      report.candidates += docs.length;
      for (const d of docs) {
        const outcome = commitDoc(home, config, index, item, d, report, (note) => {
          dupTopics++;
          apiLog({ status: 'possible-duplicate-topic', session: item.key, note });
        });
        if (!outcome) continue;
        if (outcome.status === 'foreign-topic') {
          // 单独计数 + 单独事件名：这条结论**没有落盘**，不能和「名字可能撞车」混在一起。
          foreignSkipped++;
          apiLog({
            status: 'cross-project-topic-reused',
            session: item.key,
            topic: outcome.topic,
            from_project: outcome.fromProject,
            to_project: outcome.toProject,
          });
          continue;
        }
        rememberTopic(topics, d, isUnassigned(item.project_fp) ? undefined : item.project_fp, outcome.confidence);
      }
      // 规则 5 写序：先文件后索引
      const okState = formatApiState({ status: 'ok', prompt: API_PROMPT_VERSION, hash: item.content_hash, count: 0 });
      updateSessionApiState(item.path, okState);
      index.setSessionApiState(item.key, okState);
      mark(i + 1);
    } catch (e) {
      if (e instanceof ApiTransportError) {
        // 规则 3：传输失败不写状态 → 下次自动重试；连续 3 次中止整批（§3.4）
        failed++;
        transportFails++;
        apiLog({ status: 'transport_failed', error: e.message, http_status: e.status, session: item.key, duration_ms: Date.now() - t0 });
        mark(i + 1);
        if (transportFails >= 3) {
          apiLog({ status: 'aborted', consecutive_failures: transportFails });
          stop = endpointUnavailableError(transportFails);
          break;
        }
        continue;
      }
      if (e instanceof ApiParseError) {
        // 规则 4：解析失败计数到 2 即隔离；不计入中止计数。
        // 端点已经返回了正文，连续传输失败在这里断开（§3.4「连续」）。
        transportFails = 0;
        parseFailed++;
        const strikes = item.failCount + 1;
        const nextState = strikes >= 2
          ? formatApiState({ status: 'skip', prompt: API_PROMPT_VERSION, hash: item.content_hash, count: 0 })
          : formatApiState({ status: 'fail', prompt: API_PROMPT_VERSION, hash: item.content_hash, count: strikes });
        updateSessionApiState(item.path, nextState);
        index.setSessionApiState(item.key, nextState);
        if (strikes >= 2) quarantinedNow++;
        apiLog({ status: 'parse_failed', session: item.key, strikes, duration_ms: Date.now() - t0, raw: e.raw.slice(0, 2000) });
        mark(i + 1);
        continue;
      }
      throw e;
    }
  }
  } catch (e) {
    fatal = e;
  }

  report.failed = failed;
  report.parseFailed = parseFailed;
  report.quarantined += quarantinedNow;
  report.elapsedMs = Date.now() - startedAt;
  // 跑完再数：溢出的、传输失败的、尚未隔离的 parse_failed 都还在队列里。
  // 不沿用开跑前的 overflow，否则本批排得下、中间有失败时会报 pending 0。
  const pendingAfter = materializeQueue(index, {
    since: opts.since,
    promptVersion: API_PROMPT_VERSION,
  }).pending;
  report.queuePending = pendingAfter;
  report.duplicateTopics = dupTopics;
  report.skippedForeignTopic = foreignSkipped;
  if (!stop && !fatal) {
    // §3.9 汇总分列：parse_failed 与 failed 不混。中止走退出码 2，不打印看起来已经跑完的 done 行。
    const foreign = foreignSkipped > 0 ? ` · foreign_skipped ${foreignSkipped}` : '';
    console.log(
      `[api] done: written ${report.written.length} · deduped ${report.deduped} · failed ${failed} · parse_failed ${parseFailed} · `
        + `quarantined ${report.quarantined} · elapsed ${formatElapsed(report.elapsedMs)} · pending ${pendingAfter}${foreign}`,
    );
  }
  // 规则 9：同一次运行就把已吸收会话从 PROCESS.md 待办里去掉。中止前也刷新，已产出留在索引里。
  publishGuide(home, index, config, false, report, true);
  finish(home, index, report, false);
  commitRun(home, config, report, 'process');
  if (stop) throw stop;
  if (fatal) throw fatal;
  return report;
}

/**
 * @deprecated 采集与 API 加工已拆开。新代码请用 `runPipeline`（采集）或 `runApiProcess`（加工）。
 * 保留为测试与旧调用方的别名：等同于 `runApiProcess`（不再先扫采集器）。
 */
export async function runPipelineAsync(
  home: string,
  config: OmemConfig,
  index: OmemIndex,
  opts: RunOpts = {},
): Promise<RunReport> {
  const { tier } = resolveTier(config, opts.tier ?? 'api');
  if (tier !== 'api') return runPipeline(home, config, index, opts);
  return runApiProcess(home, config, index, opts);
}

/** 一轮动作一次提交（不是每个会话一次）。 */
function commitRun(
  home: string,
  config: OmemConfig,
  report: RunReport,
  kind: 'sync' | 'process' = 'sync',
): void {
  // 一轮写过的全部文件在 beginWriteJournal 时开始记账，这里一次性取走并提交。
  const touched = endWriteJournal();
  const verb = kind === 'process' ? 'process' : 'sync';
  const vcs = autoCommit(
    home,
    config,
    `omem: ${verb} ${report.sessions} session(s), ${report.written.length} document(s)`,
    touched,
  );
  if (vcs.status === 'skipped') report.notes.push(`git: ${vcs.reason} (auto_commit=session, nothing committed)`);
}

/**
 * v0.5.0 S2：有界 watch 循环退出前，把多轮扫描共用的写台账一次性提交。
 * 调用方必须先 beginWriteJournal()，并以 deferCommit:true 跑每一轮，否则台账为空。
 */
export function commitWatchedRun(
  home: string,
  config: OmemConfig,
  rounds: number,
  sessionCount: number,
): void {
  const touched = endWriteJournal();
  const vcs = autoCommit(home, config, `omem: sync --watch-once (${rounds} round(s), ${sessionCount} session(s))`, touched);
  if (vcs.status === 'skipped') appendLog(home, 'watch-once', { rounds, reason: vcs.reason });
}

function readBodyChars(path: string): number {
  return readStoredSession(path)?.body.length ?? 0;
}

function formatElapsed(ms: number): string {
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m${s % 60}s` : `${s}s`;
}

function isUnassigned(projectFp: string | undefined): boolean {
  return !projectFp || projectFp === 'unknown';
}

/** 本批新写成的 topic 补进快照：后面的会话要看得见它（同项目续写 / 跨项目避重）。 */
function rememberTopic(
  topics: TopicSnapshot[],
  doc: DocItem,
  project: string | undefined,
  confidence: number,
): void {
  if (topics.some((t) => t.topic === doc.topic)) return;
  topics.push({
    topic: doc.topic,
    domain: doc.domain,
    project,
    created: nowIso(),
    confidence,
    content: doc.content,
  });
}

const CATALOG_CAP = 80;

/** 本项目给全文；其他项目只给名字，并且不包含已经附了全文的 slug。无指纹的会话两样都不给。 */
function catalogView(topics: TopicSnapshot[], projectFp: string | undefined): {
  existingDocs: { topic: string; content: string }[];
  topicCatalog: { topic: string; domain: string; project?: string }[];
  hidden: number;
} {
  if (isUnassigned(projectFp)) return { existingDocs: [], topicCatalog: [], hidden: 0 };
  const existingDocs = topics
    .filter((t) => t.project === projectFp)
    .map((t) => ({ topic: t.topic, content: t.content }));
  const others = topics.filter((t) => t.project !== projectFp);
  return {
    existingDocs,
    topicCatalog: others.slice(0, CATALOG_CAP).map((t) => ({ topic: t.topic, domain: t.domain, project: t.project })),
    hidden: Math.max(0, others.length - CATALOG_CAP),
  };
}

// 近似主题与跨主题合并的判定已收进 core/commit.ts（所有写入路径共用），
// 本文件只通过 result.warnings 呈现，不再自己扫一遍。

/** `commitDoc` 的三种结局：写进去了 / 跨项目撞名被跳过 / 不落盘（null，含去重命中与 O1 阻塞）。 */
type DocOutcome =
  | { status: 'written'; topic: string; confidence: number }
  | { status: 'foreign-topic'; topic: string; fromProject: string; toProject: string };

/**
 * 单份活文档落盘（§7）：topic 收敛 → 证据锚定（§7.1）→ commitEntry。
 *
 * D1-B′：写入即覆盖该 topic 的活文档，不需要 supersedes。
 * 无 project 的会话**只新建** topic：撞上既有 active 时跳过并告警（O1 边界）。
 * 返回落盘结果；被 O1 拦下或去重命中返回 null，跨项目撞名返回 `foreign-topic`
 * 交给调用方单独计数（它不是「可能重复」，是「这次没写」）。
 */
function commitDoc(
  home: string,
  config: OmemConfig,
  index: OmemIndex,
  item: QueueItem,
  doc: DocItem,
  report: RunReport,
  warnDup: (note: string) => void,
): DocOutcome | null {
  const topic = normalizeTopic(doc.topic);
  if (!topic) return null;
  const unassigned = isUnassigned(item.project_fp);
  const existing = index.findActiveByTopic(topic);
  if (unassigned && existing) {
    warnDup(`unassigned session ${item.sessionId}: topic ${topic} already exists; skipped (unassigned sessions only create new topics)`);
    return null;
  }
  // 词表里能看见别的项目的名字，但看不见正文。复用那个 slug 会整篇覆盖并搬走 project。
  if (existing?.project && !unassigned && existing.project !== item.project_fp) {
    return {
      status: 'foreign-topic',
      topic,
      fromProject: existing.project,
      toProject: item.project_fp as string,
    };
  }
  const scored = scoreApiDoc(home, { sessionId: item.sessionId, evidence: doc.evidence, content: doc.content }, index);
  const result = commitEntry(home, config, index, {
    content: doc.content,
    type: doc.type,
    domain: doc.domain,
    tags: [...doc.tags, ...scored.tags],
    project: unassigned ? undefined : item.project_fp,
    topic,
    evidence: doc.evidence,
    session_id: item.sessionId,
    source: 'llm',
    confidence: scored.confidence,
    // pipeline 也不截断：LLM 产物超限说明这一份本身不合格，落半截比不落更危险。
    // 拒绝会进 report.excluded，由 run summary 说话。
    overCap: 'reject',
  }, { dryRun: false, refreshIndex: false, refreshGuide: false });
  if ((result.redacted ?? 0) > 0) report.redacted++;
  if (result.status === 'excluded' || result.status === 'redacted-empty') report.excluded++;
  if (result.status === 'deduped') report.deduped++;
  // 近似主题由 commitEntry 统一判定，这里只负责呈现
  for (const w of result.warnings ?? []) warnDup(w);
  if (result.status === 'written' && result.topic) report.written.push(result.topic);
  // S2：批处理路径没有 Agent 读回执，差异只进审计日志，不打到终端（避免一轮刷屏）。
  if (result.diff) {
    appendLog(home, 'write-diff', {
      topic: result.topic,
      previousChars: result.diff.previousChars,
      incomingChars: result.diff.incomingChars,
    });
  }
  return result.status === 'written' ? { status: 'written', topic, confidence: scored.confidence } : null;
}

function emptyReport(tier: Tier): RunReport {
  return {
    tier,
    sessions: 0,
    skipped: 0,
    messages: 0,
    candidates: 0,
    written: [],
    deduped: 0,
    redacted: 0,
    excluded: 0,
    notes: [],
  };
}

function scanHome(config: OmemConfig, index: OmemIndex, opts: RunOpts): ScanResult {
  const since = opts.since ? parseSince(opts.since) : undefined;
  return scanSessions(index, config, {
    since,
    sessionId: opts.sessionId,
    collectors: opts.collectors,
    onProgress: opts.onProgress
      ? (done, total) => opts.onProgress!('Scanning sessions', done, total)
      : undefined,
  });
}

/** 把本批变化的对话写入 sessions/，并更新会话索引。 */
function ingest(
  home: string,
  index: OmemIndex,
  digests: SessionDigest[],
  dryRun: boolean,
  report: RunReport,
  onProgress?: (phase: string, done: number, total: number) => void,
): void {
  const total = digests.length;
  report.ingested = report.ingested ?? [];
  // F-01：本批建议查询在 dry-run 下也算（digest 还在、零写盘），给用户预览会搜什么。
  report.suggestions = suggestSearchPhrases(digests.map((d) => prepareDialogue(d).body));
  for (let i = 0; i < digests.length; i++) {
    const digest = digests[i];
    onProgress?.('Writing sessions', i + 1, total);
    report.sessions++;
    report.messages += digest.messages.length;
    report.ingested.push({
      agent: digest.agent,
      session_id: digest.session_id,
      messages: digest.messages.length,
      project_fp: digest.project_fp,
    });
    const { body, hash } = prepareDialogue(digest);
    if (dryRun) continue;
    const { path, text, apiState } = writeSessionFile(home, digest, body, hash);
    index.putSession({
      session_id: sessionKey(digest.agent, digest.session_id),
      agent: digest.agent,
      path,
      content_hash: hash,
      api_state: apiState ?? null,
      project_fp: digest.project_fp,
      msg_count: digest.messages.length,
      last_ts: digest.ended_ts,
      processed_at: nowIso(),
    }, text);
  }
}

function publishGuide(home: string, index: OmemIndex, config: OmemConfig, dryRun: boolean, report: RunReport, silent = false): void {
  // 渲染逻辑与 `refreshViews` 共用 `buildProcessGuide`，只有「计数要回报给 report」是这里多出来的。
  const { text, counts } = buildProcessGuide(home, index, config, { recordDegradation: !dryRun });
  report.waitingTopics = counts.topics;
  report.waitingUnassigned = counts.unassigned;
  report.waitingSessions = counts.sessions;
  if (!dryRun) {
    const path = writeProcessGuide(home, text);
    report.notes.push(`Processing guide written to ${path}`);
  }
  // 待办清单只写文件。终端由 omem sync 打总结，不把会话路径列出来。
  if (silent) return;
  report.notes.push('Living documents from these sessions come from `omem process` (needs a model). `omem sync` does not call one. `save_memory` is an explicit remember, same as `omem add`.');
}

// 待办清单的计算实现在 process/guide.ts（core/commit.ts 要用它刷新清单）。
// 这里保留重导出，历史调用方与测试不必改路径。
export { pendingTopics } from './guide.js';

function finish(home: string, index: OmemIndex, report: RunReport, dryRun: boolean): void {
  if (!dryRun) generateMemoryIndex(home, index);
  appendLog(home, 'run', {
    tier: report.tier,
    sessions: report.sessions,
    messages: report.messages,
    candidates: report.candidates,
    written: report.written.length,
    deduped: report.deduped,
  });
}

/**
 * 缺目录时提示用哪个环境变量覆盖。来源是采集器注册表（src/collect/registry.ts），
 * 不再手写第二份映射——手写的那份在 2026-10-26 已经和注册表漂移过一次。
 */
function rootEnvHint(id: string): string {
  const spec = COLLECTOR_SPECS[id as keyof typeof COLLECTOR_SPECS];
  if (!spec) return 'the corresponding environment variable';
  return spec.envKeys.join(' / ');
}

/** 缺目录只记提示。一个都不存在时返回 false，调用方不再加工。 */
function noteMissingRoots(report: RunReport, scan: ScanResult): boolean {
  for (const r of scan.roots) {
    // 目录在、采集器却跑不起来：必须说清是哪一路缺席，否则「少采了一批」看起来
    // 和「本来就没有」完全一样。error 优先于 exists——它才是真正的缺席原因。
    if (r.error) {
      report.notes.push(`Collector ${r.id} unavailable: ${r.error} (its sessions were skipped)`);
      continue;
    }
    if (r.exists) continue;
    report.notes.push(`Session directory not found for ${r.id}: ${r.root} (set it via ${rootEnvHint(r.id)})`);
  }
  return scan.roots.some((r) => r.exists);
}
