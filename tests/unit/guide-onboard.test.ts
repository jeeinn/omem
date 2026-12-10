// F-05：PROCESS.md 头部引导句。冷启动时宿主 Agent 读这份清单，需要知道
// 「sync 只采原文、没蒸馏就搜不到」，以及原文检索与蒸馏配置两个出口。
import { describe, it, expect } from 'vitest';
import { renderGuide } from '../../src/process/guide.js';
import type { GuideSessionRef, GuideTopic } from '../../src/process/guide.js';

const guideText = (): string => renderGuide([], 0, [], []);

describe('PROCESS.md 头部引导句（F-05）', () => {
  it('空队列时也说清 sync 不产结论、没蒸馏就搜不到', () => {
    const text = guideText();
    expect(text).toContain('No topics are waiting.');
    expect(text).toMatch(/`omem sync`[^\n]*no conclusions/i);
    expect(text).toMatch(/invisible to living-document search until distilled/i);
  });

  it('给出原文检索出口 search --sessions（冷启动零命中可用）', () => {
    expect(guideText()).toContain('`omem search --sessions`');
  });

  it('给出可选蒸馏配置入口 --setup，且明确默认关', () => {
    const text = guideText();
    expect(text).toContain('`omem process --setup`');
    expect(text).toMatch(/off by default/i);
  });

  it('不推翻现有不变量：process 蒸馏 + save_memory 只记显式', () => {
    const text = guideText();
    expect(text).toContain('Distill this list with `omem process` after `omem sync`');
    expect(text).toContain('Do not absorb these sessions with `save_memory`');
  });

  it('有待办会话时头部引导句仍在（不只在空态出现）', () => {
    const ref: GuideSessionRef = {
      path: 'C:\\nonexistent\\session.md',
      sessionId: '00000000-0000-4000-8000-000000000000',
      agent: 'workbuddy',
    };
    const topic: GuideTopic = { project: 'local:abc', sessions: [ref] };
    const text = renderGuide([topic], 0, [], []);
    expect(text).toContain('`omem process --setup`');
    expect(text).toMatch(/invisible to living-document search until distilled/i);
  });
});
