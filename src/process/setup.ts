// F-04：process --setup 只读向导。探测/预填建议只打到 stdout，绝不写盘。
//
// 安全红线（architect 核查确认）：config.toml 会被 `omem backup` 推到 git 数据仓，
// serializeConfig 会写出 key 字段（哪怕空串）。所以 setup **不调用 saveConfig**、
// 不写 config.toml 任何字段，只打印可复制的片段；key 只提示走 OMEM_API_KEY 环境变量。
import type { OmemConfig } from '../core/config.js';
import { isLoopbackBase } from './api.js';

export interface SetupOptions {
  dryRun?: boolean;
  /** 探测到的模型 id（由命令层在允许联网时填入）；dry-run 时缺席。 */
  probedModels?: string[];
}

/**
 * 生成 setup 向导文案。纯函数：只读 config + env，零写盘、零网络。
 * 端点校验复用 isLoopbackBase 的字面量判定，不另建一套口径。
 */
export function buildSetupLines(
  config: OmemConfig,
  env: NodeJS.ProcessEnv,
  opts: SetupOptions = {},
): string[] {
  const base = (env.OMEM_API_BASE ?? config.api.base).replace(/\/+$/, '');
  const model = env.OMEM_API_MODEL ?? config.api.model;
  const hasKey = Boolean(env.OMEM_API_KEY ?? config.api.key);
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return ['Process setup', `  Invalid API base: ${base}`, '  Expected e.g. http://localhost:11434/v1'];
  }

  const isLocal = isLoopbackBase(base);
  const lines: string[] = ['Process setup'];
  lines.push(`  base: ${base} (${isLocal ? 'loopback, no key needed' : 'non-local'})`);

  // 非本机：必须 https + key（与 resolveApiConfig 的 §3.2 护栏同口径）。
  if (!isLocal) {
    if (url.protocol !== 'https:') {
      lines.push('  Plain http to a non-local endpoint is not allowed; use https:// or a loopback endpoint.');
    }
    if (!hasKey) {
      lines.push('  A non-local endpoint requires a key: set OMEM_API_KEY in the environment (never in config.toml).');
    }
    lines.push('  Session transcripts will leave this machine; secrets are redacted, business content is not.');
  }

  lines.push(`  model: ${model || '(not configured)'}`);
  if (opts.probedModels && opts.probedModels.length > 0) {
    lines.push(`  Available models at this endpoint: ${opts.probedModels.slice(0, 5).join(', ')}`);
  } else if (opts.dryRun) {
    lines.push('  dry-run: model probe skipped; no request sent (not probed).');
  }

  lines.push('');
  lines.push('  To use this endpoint:');
  lines.push(`    omem process --base ${base}${model ? ` --model ${model}` : ' --model <id>'}`);
  if (!isLocal) lines.push('    set OMEM_API_KEY in the environment first.');
  lines.push('');
  lines.push('  Nothing was written to config.toml — copy the lines above, or set OMEM_API_BASE / OMEM_API_MODEL.');
  return lines;
}
