// 共享上下文：加载 config + 打开索引。未初始化时给出可操作提示。
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import type { OmemConfig } from './config.js';
import { OmemIndex } from './index.js';
import { files, omemHome } from './paths.js';
import { UsageError } from './util.js';

export interface Ctx {
  home: string;
  config: OmemConfig;
  index: OmemIndex;
}

/**
 * 是否已走过 `omem init`：目录存在且有 `config.toml`。
 * 仅 mkdir 出的空目录不算初始化——否则 search 会静默「No memories」而不是提示先 init。
 */
export function isStoreInitialized(home: string): boolean {
  return existsSync(home) && existsSync(files.config(home));
}

export function openCtx(opts: { create?: boolean } = {}): Ctx {
  const home = omemHome();
  if (!opts.create && !isStoreInitialized(home)) {
    if (!existsSync(home)) {
      throw new UsageError(`Not initialized: ${home} does not exist. Run omem init first`);
    }
    throw new UsageError(`Not initialized: ${home} has no config.toml. Run omem init first`);
  }
  const config = loadConfig(home);
  const index = new OmemIndex(home);
  // 一致性协议（规格 §2.3）：下次访问即检出外部编辑（Obsidian 改了文件）→ 增量重建。
  // MVP 规模（<1 万条）下同步对账成本可忽略；规模化后应改为 watcher 推送 + 启动时抽检。
  index.catchUp();
  return { home, config, index };
}
