// 待办清单的降级记录：**只在降级级别变化时**写一条日志。
//
// 为什么不再逐轮记：真实库的 PROCESS.md 长期顶在 45 KB 预算上，每一轮 sync / process
// 都会降级。逐轮记一条等于把日志变成心跳，真正需要看见的「这一轮突然降级了」反而被
// 淹掉（采集路径接入 buildProcessGuide 之后，这一点才显形——此前只有写入路径记账）。
//
// 级别存在 logs/ 里：不进版本控制、丢了最多多记一条，不影响渲染本身。
import { readFileSync } from 'node:fs';
import { files } from '../core/paths.js';
import { atomicWrite } from '../core/util.js';
import { appendLog } from '../core/log.js';

/** 一次渲染的形态：level 0 = 未降级。 */
export interface GuideShape {
  level: number;
  groupCap: number | null;
  bytes: number;
}

/**
 * 记一笔降级/恢复。级别与上次相同就什么也不做。
 *
 * 恢复（level 回到 0）也要记一次：否则「降级又恢复」这段历史在日志里完全消失，
 * 只剩一条很久以前的 level 2，读日志的人会以为它一直降着。
 */
export function noteDegradation(home: string, info: GuideShape): void {
  const path = files.guideState(home);
  let previous: number | null = null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { level?: unknown };
    previous = typeof raw.level === 'number' ? raw.level : null;
  } catch {
    previous = null; // 首次运行或状态文件坏了：当作「不知道」，照常记一条
  }
  if (previous === null && info.level === 0) return; // 健康的库不该产生日志
  if (previous === info.level) return;

  appendLog(home, 'guide', { degraded: info.level > 0, ...info });
  try {
    atomicWrite(path, `${JSON.stringify({ level: info.level })}\n`);
  } catch {
    // 状态写不下去，下次会再记一条——重复一条日志比漏记安全。
  }
}
