// Cursor / Grok Build agent transcript 只读解析。
// 路径仍是 ~/.cursor/projects/<encoded-cwd>/agent-transcripts/<uuid>/<uuid>.jsonl
// （本机核实：Grok Build 没有单独的 ~/.grok，会话还在这条目录下）。
// 行格式是 { role, message: { content: [{ type: "text"|"tool_use", ... }] } }，没有 Claude Code 的 type 字段。
// 项目指纹从目录名反解 cwd，再走 resolveProjectFp（git remote 优先）。只读。子 agent 目录 subagents/ 不采集。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { decodeProjectDir } from './codebuddy.js';
import { resolveProjectFp, type SessionFile } from './claude-code.js';
import { stripHarness } from './dialogue.js';
import type { SessionDigest, UnifiedMessage } from './types.js';

/**
 * `<projects>/<encoded-cwd>/agent-transcripts/<id>/<id>.jsonl` → 真实 cwd。
 * 解不开就 undefined。这三类目录名本来就解不开，不是漏判：
 * `…-workspace-json`、`…-cursor-worktrees-…`（`.cursor` 的点在编码里被吃掉）、`empty-window`。
 */
export function cwdFromCursorTranscript(filePath: string): string | undefined {
  const parts = filePath.split(/[\\/]/);
  const idx = parts.lastIndexOf('agent-transcripts');
  if (idx < 1) return undefined;
  const cwd = decodeProjectDir(parts[idx - 1]);
  if (!cwd) return undefined;
  // 目录名里的盘符是小写；采集器别处存的是真实大小写。
  return cwd.replace(/^([a-z]):/, (_, drive: string) => `${drive.toUpperCase()}:`);
}

/** 只列主会话 `<project>/agent-transcripts/<id>/<id>.jsonl`，跳过 subagents。 */
export function listCursorTranscripts(root: string, opts: { since?: Date } = {}): SessionFile[] {
  if (!existsSync(root)) return [];
  const out: SessionFile[] = [];
  for (const proj of readdirSync(root)) {
    const transcripts = join(root, proj, 'agent-transcripts');
    if (!existsSync(transcripts)) continue;
    let ids: string[];
    try {
      ids = readdirSync(transcripts);
    } catch {
      continue;
    }
    for (const id of ids) {
      const path = join(transcripts, id, `${id}.jsonl`);
      let st;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (opts.since && st.mtimeMs < opts.since.getTime()) continue;
      out.push({ path, sessionId: id, mtimeMs: st.mtimeMs });
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text as string)
    .join('\n')
    .trim();
}

/** 解析单个 Cursor transcript。tool_use 不进入消息。 */
export function parseCursorTranscript(path: string): SessionDigest | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const sessionId = basename(path, '.jsonl');
  const cwd = cwdFromCursorTranscript(path);
  const projectFp = cwd ? resolveProjectFp(cwd) : 'unknown';
  const messages: UnifiedMessage[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const role = j.role === 'user' || j.role === 'assistant' ? j.role : null;
    if (!role) continue;
    const content = stripHarness(extractText(j.message?.content ?? j.content));
    if (!content) continue;
    messages.push({
      session_id: sessionId,
      agent: 'cursor',
      ts: typeof j.timestamp === 'string' ? j.timestamp : new Date(0).toISOString(),
      project_fp: projectFp,
      role,
      content,
      msg_uuid: `${sessionId}#${i}`,
      cwd,
    });
  }
  if (messages.length === 0) return null;
  return {
    session_id: sessionId,
    agent: 'cursor',
    project_fp: projectFp,
    cwd,
    started_ts: messages[0].ts,
    ended_ts: messages[messages.length - 1].ts,
    messages,
  };
}
