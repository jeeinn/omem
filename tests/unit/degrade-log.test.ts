// 降级日志：只在**级别变化**时记一条。
//
// 背景：真实库的 PROCESS.md 长期顶在 45 KB 预算上，每轮 sync / process 都降级。
// 逐轮记一条会把日志变成心跳，真正异常的那一次反而看不出来。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { noteDegradation } from '../../src/process/degrade-log.js';
import { rmSync } from 'node:fs';
import { tailLog } from '../../src/core/log.js';
import { files } from '../../src/core/paths.js';
import { makeHome, cleanupHome } from './helpers.js';

let home: string;

interface GuideEvent { event?: string; degraded?: boolean; level?: number }

function guideEvents(): GuideEvent[] {
  return tailLog(home, 200)
    .map((l) => {
      try {
        return JSON.parse(l) as GuideEvent;
      } catch {
        return null;
      }
    })
    .filter((e): e is GuideEvent => e?.event === 'guide');
}

beforeEach(() => {
  home = makeHome();
});
afterEach(() => {
  cleanupHome(home);
});

describe('degrade-log', () => {
  it('同一级别重复渲染只记一条', () => {
    noteDegradation(home, { level: 2, groupCap: 5, bytes: 45_001 });
    noteDegradation(home, { level: 2, groupCap: 5, bytes: 45_400 });
    noteDegradation(home, { level: 2, groupCap: 4, bytes: 45_900 });
    expect(guideEvents()).toHaveLength(1);
  });

  it('级别变化各记一条，恢复也记', () => {
    noteDegradation(home, { level: 2, groupCap: 5, bytes: 45_001 });
    noteDegradation(home, { level: 3, groupCap: 2, bytes: 46_000 });
    noteDegradation(home, { level: 0, groupCap: null, bytes: 44_000 });

    const events = guideEvents();
    expect(events.map((e) => e.level)).toEqual([2, 3, 0]);
    expect(events.map((e) => e.degraded)).toEqual([true, true, false]);
  });

  it('健康的库不产生日志', () => {
    noteDegradation(home, { level: 0, groupCap: null, bytes: 44_000 });
    expect(guideEvents()).toHaveLength(0);
  });

  it('状态文件丢失后重新记一条（宁可重复，不能漏）', () => {
    noteDegradation(home, { level: 2, groupCap: 5, bytes: 45_001 });
    rmSync(files.guideState(home), { force: true });
    noteDegradation(home, { level: 2, groupCap: 5, bytes: 45_001 });
    expect(guideEvents()).toHaveLength(2);
  });
});
