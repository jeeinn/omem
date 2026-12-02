// Agent 侧的行为指令文本：MCP `initialize.instructions` 与 `omem context --for` 共用一套规则句。
//
// 为什么需要这个模块：`save_memory` 的描述指向 initialize.instructions，
// 两条写入（当场记住 / 会话整理）只在这里写一次，避免工具描述再手写一份。
//
// 两条最容易被改漂的规则（evidence 门槛、置信度来源）抽成常量，供
// `context/export.ts` 的 marker 段与这里的 MCP 文本共用。
import { dirs, files } from '../core/paths.js';

export const RULE_EVIDENCE =
  '`evidence` must be one or more quotes of at least 12 consecutive characters copied from a `## user` section of that session; assistant text does not count';

export const RULE_CONFIDENCE =
  '`confidence` is the only trust number: 0.35 ungrounded, 0.55 anchored to a quoted `## user` line, up to 0.80 with independent corroboration. `omem process` must not write 0.90. An explicit remember via `save_memory` is `omem add`: confidence 0.9';

/** 多跳检索：先逐个子问题查。拼起来的查询没有全词命中时是部分匹配。 */
export const RULE_MULTIHOP =
  'For multi-hop questions, search one subquestion at a time. Keywords are AND-matched on a full hit; otherwise a combined query is partial. For past values, use `as_of`.';

/**
 * MCP `initialize.instructions` 正文。
 * 长度控制在 2KB 以内：部分客户端会截断或拒收过长的 instructions。
 */
export function mcpInstructions(home: string): string {
  const guide = files.processGuide(home);
  const knowledge = dirs.knowledge(home);
  return [
    `omem: git-native memory; Markdown under ${knowledge} is the source of truth (index is derived).`,
    '',
    'Writes:',
    '1. Explicit remember in this chat: `save_memory` with `topic` and `content` only (same as `omem add`, confidence 0.9). Do not pass session_id or evidence — this chat is not in sessions/ yet.',
    `2. Living documents from past sessions: the user runs \`omem sync\`, then \`omem process\`. ${guide} lists what is still unprocessed. Do not distill it yourself.`,
    '',
    `Retrieving: ${RULE_MULTIHOP}`,
    '',
    `Hard: no near-duplicates; never delete; this conversation is not a memory; each write makes one local git commit (push = omem backup). ${RULE_CONFIDENCE}`,
    '',
    `Grounding: ${RULE_EVIDENCE}. An unmatched quote makes the entry 0.35 \`ungrounded\` — check the response.`,
    '',
    'Correction: rewrite the same topic with corrected content and tell the user; never silently edit files.',
  ].join('\n');
}
