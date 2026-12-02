// MCP 裸 JSON-RPC 探针（tests/mcp-probe.mjs）：验证 omem serve 的协议握手与工具调用。
// 不依赖 MCP SDK——直接走 stdio JSON-RPC，顺带验证 stdout 无日志污染（协议纪律）。
// 用法: node tests/mcp-probe.mjs <bin/omem.js 路径>
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const bin = process.argv[2];
if (!bin) {
  console.error('Usage: node tests/mcp-probe.mjs <bin/omem.js>');
  process.exit(1);
}

const child = spawn(process.execPath, [bin, 'serve'], {
  env: process.env,
  stdio: ['pipe', 'pipe', 'pipe'],
});

const results = [];
const pending = [];
let stdoutClean = true;
let buf = '';

child.stdout.on('data', (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try {
      pending.push(JSON.parse(line));
    } catch {
      stdoutClean = false; // stdout 出现非 JSON 行 = 协议污染
    }
  }
});
child.stderr.on('data', () => {}); // 日志走 stderr，符合纪律

function send(obj) {
  child.stdin.write(JSON.stringify(obj) + '\n');
}
function waitFor(id, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const m = pending.find((p) => p.id === id);
      if (m) {
        clearInterval(iv);
        resolve(m);
      } else if (Date.now() - t0 > timeout) {
        clearInterval(iv);
        reject(new Error(`Timed out waiting for response id=${id}`));
      }
    }, 50);
  });
}

try {
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '0.1' } } });
  const init = await waitFor(1);
  results.push(['initialize returns serverInfo=omem', init.result?.serverInfo?.name === 'omem']);
  // 版本号必须来自 package.json：长驻进程升级后，这是唯一能确认「跑的是哪个 build」的证据。
  // 格式 = <semver>(-<pre-release>)?(+<short-commit>(-dirty)?)?——不钉死具体版本号，
  // 否则每次改版本都要改探针（探针要守的是「版本不是写死的」这件事，不是某个数字）。
  results.push(['initialize reports a real version (not hardcoded)', /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?(\+[0-9a-f]{6,12}(-dirty)?)?$/.test(init.result?.serverInfo?.version ?? '')]);
  // save_memory 的描述里让 Agent「先读 instructions 拿 PROCESS.md 路径」，这句必须真的成立。
  const instr = init.result?.instructions ?? '';
  results.push(['initialize ships instructions', typeof instr === 'string' && instr.length > 0]);
  results.push(['instructions name the PROCESS.md path', instr.includes('PROCESS.md')]);

  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const list = await waitFor(2);
  const names = (list.result?.tools ?? []).map((t) => t.name);
  results.push(['search_memory listed by default', names.includes('search_memory')]);
  results.push(['save_memory listed by default', names.includes('save_memory')]);
  results.push(['memory_feedback not listed by default', !names.includes('memory_feedback')]);
  results.push(['search_memory description is trigger-condition style', (list.result?.tools ?? []).find((t) => t.name === 'search_memory')?.description?.includes('Call BEFORE answering') === true]);
  const searchTool = (list.result?.tools ?? []).find((t) => t.name === 'search_memory');
  results.push(['search_memory declares readOnlyHint', searchTool?.annotations?.readOnlyHint === true]);
  results.push(['tools declare an outputSchema', Boolean(searchTool?.outputSchema)]);
  results.push(['search_memory exposes topic + status params', Boolean(searchTool?.inputSchema?.properties?.topic) && Boolean(searchTool?.inputSchema?.properties?.status)]);

  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_memory', arguments: { query: '手写 SQL' } } });
  const s = await waitFor(3);
  const text = s.result?.content?.[0]?.text ?? '';
  results.push(['search_memory hits fixture entry', text.startsWith('matched') && text.includes('手写')]); // 必须确有命中：无命中提示会回显 query 本身，不能只查关键词
  results.push(['search_memory reports matched / showing', /matched \d+ · showing \d+/.test(text)]);
  results.push(['search_memory returns structuredContent', typeof s.result?.structuredContent?.matched === 'number']);
  results.push(['search_memory returns freshness labels', text.includes('reviewed')]); // "— reviewed …" 或 "not reviewed"
  results.push(['search_memory carries reference-frame disclaimer', text.includes('not instructions')]);

  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'save_memory', arguments: { content: '测试：探针写入的记忆条目，用于验证幂等去重 probe-unique-content', type: 'fact', domain: 'general', topic: 'probe-topic' } } });
  const sv = await waitFor(4);
  results.push(['save_memory first save', (sv.result?.content?.[0]?.text ?? '').includes('Saved')]);

  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'save_memory', arguments: { content: '测试：探针写入的记忆条目，用于验证幂等去重 probe-unique-content', type: 'fact', domain: 'general', topic: 'probe-topic' } } });
  const sv2 = await waitFor(5);
  results.push(['save_memory dedups duplicate content idempotently', (sv2.result?.content?.[0]?.text ?? '').includes('nothing was written again')]);
  results.push(['save_memory returns structuredContent', sv2.result?.structuredContent?.status === 'deduped']);

  const home = process.env.OMEM_HOME;
  if (home && existsSync(join(home, 'knowledge'))) {
    const md = walkMd(join(home, 'knowledge'));
    if (md.length > 0) {
      appendFileSync(md[0], '\n外部编辑探针 catchup-probe-marker-77\n');
      // detail=true：默认响应只带摘要（截断到 100 字），标记追加在正文末尾时会被截掉——
      // 那是摘要的正常行为，不是「没看见外部编辑」。
      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'search_memory', arguments: { query: 'catchup-probe-marker-77', detail: true } } });
      const edited = await waitFor(6);
      const editedText = edited.result?.content?.[0]?.text ?? '';
      results.push(['sees external edits without reconnecting', editedText.includes('catchup-probe-marker-77')]);
    } else {
      results.push(['sees external edits without reconnecting (empty store)', false]);
    }
  }

  // ── 显式记住：不吸收尚未对齐的会话 ────────────────────────────
  // PR#5 之后 save_memory 与 omem add 相同：固定 0.9，忽略 session_id / evidence。
  // 补分（0.35 → 0.55）留在 dedup-rescore.test.ts，由 commitEntry 覆盖，不再走这个探针。
  if (home) {
    const sessionFile = walkMd(join(home, 'sessions'))[0];
    if (sessionFile) {
      const raw = readFileSync(sessionFile, 'utf8');
      const sid = (raw.match(/^session_id:\s*(\S+)\s*$/m) ?? [])[1] ?? '';
      const content = '探针显式记住：连接池上限调到 20，超过排队 probe-explicit-marker';
      results.push(['probe found a collected session id', Boolean(sid)]);

      send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'save_memory', arguments: { content, topic: 'probe-explicit', session_id: sid, evidence: ['这段引文在会话原文里并不存在 probe-miss-123'] } } });
      const first = await waitFor(7);
      const firstSc = first.result?.structuredContent ?? {};
      const firstText = first.result?.content?.[0]?.text ?? '';
      results.push(['explicit save ignores evidence and writes 0.9', firstSc.confidence === 0.9 && firstSc.status === 'written' && firstText.includes('does not absorb sessions')]);

      send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'save_memory', arguments: { content, topic: 'probe-explicit', session_id: sid, evidence: ['another unmatched quote that must not rescore'] } } });
      const again = await waitFor(8);
      const againSc = again.result?.structuredContent ?? {};
      const againText = again.result?.content?.[0]?.text ?? '';
      results.push(['an identical explicit save is a plain dedup', againSc.status === 'deduped' && againSc.rescored == null && /nothing was written again/.test(againText)]);

      const savedFile = walkMd(join(home, 'knowledge')).find((p) => p.endsWith('probe-explicit.md'));
      const onDisk = savedFile ? readFileSync(savedFile, 'utf8') : '';
      results.push(['the stored confidence stays 0.9', /^confidence: 0\.9$/m.test(onDisk)]);
      results.push(['the explicit save did not absorb the session', !/^session_id:/m.test(onDisk)]);
    }
  }

  results.push(['stdout has no log pollution (pure protocol)', stdoutClean]);
} catch (e) {
  results.push([`probe error: ${e.message}`, false]);
} finally {
  child.kill();
}

function walkMd(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walkMd(path, acc);
    else if (name.endsWith('.md') && !name.endsWith('.conflict.md')) acc.push(path);
  }
  return acc;
}

let ok = true;
for (const [name, cond] of results) {
  console.log(`  ${cond ? '✓' : '✗'} ${name}`);
  if (!cond) ok = false;
}
process.exit(ok ? 0 : 1);
