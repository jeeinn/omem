// 主题快照：加工侧（全文注入 + 跨项目词表）与清单侧（PROCESS.md 的 `## Topics`）共用一份来源。
//
// 之前两处各写一遍 `listEntries`，字段口径随即分叉：加工侧有 domain 没 created，
// 清单侧有 created 没 domain。合并成一个投影后，两边只是各取所需。
import { listEntries } from '../core/store.js';

export interface TopicSnapshot {
  topic: string;
  domain: string;
  project?: string;
  created: string;
  confidence: number;
  /**
   * 活文档正文。加工侧要给同项目会话注入全文；清单侧（词表）永远不读它。
   * 注意 `listEntries` 本来就整篇读文件，所以这份「全文」不是额外成本。
   */
  content: string;
}

/**
 * 全部 active topic 的快照，按 created 从新到旧。
 *
 * 同 topic 出现多份 active 是异常态（覆盖写入不该产生它），取 created 最新的一份，
 * 与 `index.findActiveByTopic`、`collectExistingTopics` 原有口径一致。
 * 排序放这里而不是交给调用方：加工侧按「最近创建」截断词表，需要一个确定的顺序。
 */
export function loadTopicSnapshot(home: string): TopicSnapshot[] {
  const byTopic = new Map<string, TopicSnapshot>();
  for (const loc of listEntries(home)) {
    const fm = loc.entry.fm;
    if (fm.status !== 'active' || !fm.topic) continue;
    const prev = byTopic.get(fm.topic);
    if (prev && prev.created >= fm.created) continue;
    byTopic.set(fm.topic, {
      topic: fm.topic,
      domain: fm.domain,
      project: fm.project,
      created: fm.created,
      confidence: fm.confidence,
      content: loc.entry.body,
    });
  }
  return [...byTopic.values()].sort((a, b) => (a.created < b.created ? 1 : -1));
}
