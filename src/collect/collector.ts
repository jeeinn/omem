// 采集器注册表。scanSessions 依次扫描已注册的采集器。
// 每个采集器只读自己的会话目录；某个目录不存在时记下提示，不挡住其余采集器。
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { OmemIndex } from '../core/index.js';
import type { OmemConfig } from '../core/config.js';
import { expandHome } from '../core/paths.js';
import { listSessionFiles, parseSessionFile, defaultProjectsRoot } from './claude-code.js';
import type { SessionFile } from './claude-code.js';
import { listCursorTranscripts, parseCursorTranscript } from './cursor.js';
import { parseWorkbuddyFile } from './workbuddy.js';
import { parseQwenworkFile } from './qwenwork.js';
import { listDoubaoSessions, parseDoubaoFile, defaultDoubaoRoot } from './doubao.js';
import { listDeepSeekSessions, parseDeepSeekFile, defaultDeepSeekRoot, deepseekZstdError } from './deepseek.js';
import { listQoderSessions, parseQoderFile, defaultQoderRoot, defaultQoderCnRoot } from './qoder.js';
import { listCatpawTranscripts, parseCatpawFile, defaultCatpawRoot } from './catpaw.js';
import {
  listCodeBuddySessionsBothRoots,
  parseCodeBuddyFile,
  defaultCodeBuddyRoot,
  defaultCodeBuddyCnRoot,
} from './codebuddy.js';
import { prepareDialogue, sessionKey } from './session-store.js';
import type { SessionDigest } from './types.js';
import { COLLECTOR_IDS, COLLECTOR_SPECS, type CollectorId } from './registry.js';

export { COLLECTOR_IDS, type CollectorId };
export { COLLECTOR_SPECS, allCollectorEnvKeys } from './registry.js';

export interface Collector {
  id: string;
  root(): string;
  list(): { path: string; sessionId: string; mtimeMs: number }[];
  parse(path: string): SessionDigest | null;
  /**
   * 可选自检：返回 undefined 表示可用，否则返回不可用原因。
   * 用于「目录存在但这个采集器根本跑不起来」的情况（例如解压器缺失），
   * 让 sync 能把原因报出来，而不是静默少采一批会话。
   */
  preflight?(): string | undefined;
}

/** 配置以 ~ 开头时允许环境变量覆盖；绝对路径以配置为准（测试隔离）。 */
function rootFrom(configured: string, envKey: string, env: NodeJS.ProcessEnv = process.env): string {
  if (configured.startsWith('~')) return expandHome(env[envKey] || configured);
  return configured;
}

/**
 * `[collect].exclude_paths` 的唯一裁决点：路径精确命中，或位于该目录之下。
 *
 * 只做路径判断，不做内容或关键词判断（exclude_keywords 已删除、不再生效）。
 * `~` 开头按 home 展开；分隔符统一成 `/`；Windows 下大小写不敏感。
 * 不解释 glob、不做子串匹配——「包含某个词就跳过」会误伤同名的兄弟目录。
 */
const PATH_CASE_INSENSITIVE = process.platform === 'win32';

function normalizedPath(p: string): string {
  // 先统一分隔符再 resolve：Linux 上 `resolve('a\\b')` 不会把 `\` 当分隔符，
  // 后置 replace 救不回来，exclude_paths 配 Windows 风格路径就会漏拦。
  const slash = p.replace(/\\/g, '/');
  const expanded = slash.startsWith('~') ? expandHome(slash) : slash;
  const out = resolve(expanded).replace(/\\/g, '/').replace(/\/+$/, '');
  return PATH_CASE_INSENSITIVE ? out.toLowerCase() : out;
}

export function isExcludedPath(filePath: string, excludes: readonly string[] = []): boolean {
  if (excludes.length === 0) return false;
  const target = normalizedPath(filePath);
  return excludes.some((raw) => {
    const e = raw?.trim();
    if (!e) return false;
    const ex = normalizedPath(e);
    return target === ex || target.startsWith(ex + '/');
  });
}

export function getCollector(id: string, config: OmemConfig, env: NodeJS.ProcessEnv = process.env): Collector {
  if (id === 'claude-code') {
    const root = config.collect.claude_projects.startsWith('~')
      ? defaultProjectsRoot(env)
      : config.collect.claude_projects;
    return { id, root: () => root, list: () => listSessionFiles(root), parse: (path) => parseSessionFile(path) };
  }
  if (id === 'workbuddy') {
    const root = rootFrom(config.collect.workbuddy_projects, COLLECTOR_SPECS.workbuddy.envKeys[0], env);
    return { id, root: () => root, list: () => listSessionFiles(root), parse: (path) => parseWorkbuddyFile(path) };
  }
  if (id === 'cursor') {
    const root = rootFrom(config.collect.cursor_projects, COLLECTOR_SPECS.cursor.envKeys[0], env);
    return { id, root: () => root, list: () => listCursorTranscripts(root), parse: (path) => parseCursorTranscript(path) };
  }
  if (id === 'qwenwork') {
    const root = rootFrom(config.collect.qwenwork_projects, COLLECTOR_SPECS.qwenwork.envKeys[0], env);
    return { id, root: () => root, list: () => listSessionFiles(root), parse: (path) => parseQwenworkFile(path) };
  }
  if (id === 'doubao') {
    // 豆包默认根在 %LOCALAPPDATA%（不在 home）：配置以 ~ 开头时走平台探测的默认路径，
    // env OMEM_DOUBAO_PROJECTS 优先；绝对路径（测试隔离）直接采用。
    const root = config.collect.doubao_projects.startsWith('~')
      ? defaultDoubaoRoot(env)
      : config.collect.doubao_projects;
    return { id, root: () => root, list: () => listDoubaoSessions(root), parse: (path) => parseDoubaoFile(path) };
  }
  if (id === 'deepseek') {
    const root = config.collect.deepseek_projects.startsWith('~')
      ? defaultDeepSeekRoot(env)
      : config.collect.deepseek_projects;
    return {
      id,
      root: () => root,
      list: () => listDeepSeekSessions(root),
      parse: (path) => parseDeepSeekFile(path),
      preflight: () => deepseekZstdError(),
    };
  }
  if (id === 'qoder') {
    const rootIntl = config.collect.qoder_projects.startsWith('~')
      ? defaultQoderRoot(env)
      : config.collect.qoder_projects;
    const rootCn = config.collect.qoder_cn_projects.startsWith('~')
      ? defaultQoderCnRoot(env)
      : config.collect.qoder_cn_projects;
    // Qoder 双根：国际版 + 中文版。root() 返回主根（国际版）用于展示。
    // list() 合并两边，parse() 按文件所属根选择（此处逻辑相同，统一用 parseQoderFile）。
    return {
      id,
      root: () => rootIntl,
      list: () => {
        const a = listQoderSessions(rootIntl);
        const b = listQoderSessions(rootCn);
        // 去重：同一 session_id 保留 mtime 最新那份
        const byId = new Map<string, SessionFile>();
        for (const f of [...a, ...b]) {
          const ex = byId.get(f.sessionId);
          if (!ex || f.mtimeMs > ex.mtimeMs) byId.set(f.sessionId, f);
        }
        return [...byId.values()].sort((x, y) => x.mtimeMs - y.mtimeMs);
      },
      parse: (path) => parseQoderFile(path),
    };
  }
  if (id === 'catpaw') {
    const root = rootFrom(config.collect.catpaw_projects, COLLECTOR_SPECS.catpaw.envKeys[0], env);
    return { id, root: () => root, list: () => listCatpawTranscripts(root), parse: (path) => parseCatpawFile(path) };
  }
  if (id === 'codebuddy') {
    const rootIntl = config.collect.codebuddy_projects.startsWith('~')
      ? defaultCodeBuddyRoot(env)
      : config.collect.codebuddy_projects;
    const rootCn = config.collect.codebuddy_cn_projects.startsWith('~')
      ? defaultCodeBuddyCnRoot(env)
      : config.collect.codebuddy_cn_projects;
    // CodeBuddy 双根：国际版 + 中文版，格式相同。
    // root() 返回主根（国际版）用于展示；list() 合并两边并按 session_id 去重。
    return {
      id,
      root: () => rootIntl,
      list: () => listCodeBuddySessionsBothRoots(rootIntl, rootCn),
      parse: (path) => parseCodeBuddyFile(path),
    };
  }
  throw new Error(`Unknown collector: ${id} (supported: ${COLLECTOR_IDS.join(' / ')})`);
}

export interface ScanRoot {
  id: string;
  root: string;
  exists: boolean;
  /** 采集器自检或枚举失败的原因；有值表示这一路会话被跳过了。 */
  error?: string;
}

export interface ScanResult {
  digests: SessionDigest[];
  skipped: number;
  roots: ScanRoot[];
  /** 被 `[collect].exclude_paths` 挡下的会话文件数（与内容未变化的 skipped 分开计）。 */
  excludedPaths: number;
}

export function scanSessions(
  index: OmemIndex,
  config: OmemConfig,
  opts: { since?: Date; sessionId?: string; collectors?: readonly string[]; onProgress?: (done: number, total: number) => void } = {},
): ScanResult {
  const digests: SessionDigest[] = [];
  const roots: ScanRoot[] = [];
  let skipped = 0;
  let excludedPaths = 0;
  const excludes = config.collect.exclude_paths ?? [];
  const work: { collector: Collector; path: string }[] = [];
  const ids = opts.collectors && opts.collectors.length > 0 ? opts.collectors : COLLECTOR_IDS;
  for (const id of ids) {
    // 一个采集器坏掉不能带走整轮 sync：加载 / 自检 / 枚举三处分别兜底。
    // 失败只让这一路缺席，原因记进 ScanRoot.error 由上层渲染成一条 note。
    const entry: ScanRoot = { id, root: '', exists: false };
    let collector: Collector | undefined;
    let files: { path: string; sessionId: string; mtimeMs: number }[] = [];
    try {
      collector = getCollector(id, config);
      entry.root = collector.root();
      entry.exists = existsSync(entry.root);
      if (entry.exists) {
        const preflight = collector.preflight?.();
        if (preflight) entry.error = preflight;
        else files = collector.list();
      }
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
    }
    roots.push(entry);
    if (entry.error || !entry.exists || !collector) continue;
    for (const f of files.filter((f) => (opts.sessionId ? f.sessionId === opts.sessionId : true))) {
      if (isExcludedPath(f.path, excludes)) {
        excludedPaths++;
        continue;
      }
      work.push({ collector, path: f.path });
    }
  }
  const total = work.length;
  opts.onProgress?.(0, total);
  for (let i = 0; i < work.length; i++) {
    opts.onProgress?.(i + 1, total);
    const { collector, path } = work[i];
    const digest = collector.parse(path);
    if (!digest) continue;
    if (opts.since && new Date(digest.ended_ts) < opts.since) continue;
    const rec = index.getSession(sessionKey(digest.agent, digest.session_id));
    const { hash } = prepareDialogue(digest);
    if (!opts.sessionId && rec?.content_hash && rec.content_hash === hash) {
      skipped++;
      continue;
    }
    digests.push(digest);
  }
  return { digests, skipped, roots, excludedPaths };
}
