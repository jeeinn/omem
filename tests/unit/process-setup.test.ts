// F-04：process --setup 是只读向导——探测/预填建议、打印片段，绝不写盘。
// 安全红线（来自安全收紧）：config.toml 会被 omem backup 推 git，setup 不得碰它。
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildSetupLines } from '../../src/process/setup.js';
import { cmdProcess } from '../../src/commands/process.js';
import { makeHome, cleanupHome, isolateAllCollectors } from './helpers.js';
import { files } from '../../src/core/paths.js';
import { defaultConfig, saveConfig } from '../../src/core/config.js';
import type { OmemConfig } from '../../src/core/config.js';

function cfg(over: Partial<OmemConfig['api']> = {}): OmemConfig {
  // 只要 api 段形状正确即可；setup 不读其他段。
  return {
    api: {
      base: 'http://localhost:11434/v1',
      model: '',
      key: '',
      limit: 20,
      timeout_ms: 0,
      max_input_chars: 0,
      ...over,
    },
  } as OmemConfig;
}

describe('process --setup: zero-write wizard', () => {
  it('shows loopback endpoint without a key and suggests a concrete command', () => {
    const text = buildSetupLines(cfg(), {}, { dryRun: true }).join('\n');
    expect(text).toContain('loopback');
    expect(text).toContain('no key needed');
    expect(text).toContain('omem process --base');
    expect(text).toContain('--model');
  });

  it('does not claim anything was written', () => {
    const text = buildSetupLines(cfg(), {}, { dryRun: true }).join('\n');
    expect(text).toContain('Nothing was written to config.toml');
  });

  it('warns on a non-local endpoint and forces the key to the environment', () => {
    const text = buildSetupLines(cfg({ base: 'https://api.deepseek.com/v1' }), {}, { dryRun: true }).join('\n');
    expect(text).toContain('non-local');
    expect(text).toContain('OMEM_API_KEY');
    expect(text).not.toContain('write config.toml');
    expect(text).toContain('leave this machine');
  });

  it('rejects plain http to a non-local endpoint in guidance', () => {
    const text = buildSetupLines(cfg({ base: 'http://example.com/v1' }), {}, { dryRun: true }).join('\n');
    expect(text).toContain('https');
    expect(text).toContain('not allowed');
  });

  it('reports the configured model when present', () => {
    const text = buildSetupLines(cfg({ model: 'minicpm5-2b' }), {}, { dryRun: true }).join('\n');
    expect(text).toContain('minicpm5-2b');
  });

  it('does not leak a key value, even when one is set', () => {
    const text = buildSetupLines(cfg(), { OMEM_API_KEY: 'sk-super-secret' }, { dryRun: true }).join('\n');
    expect(text).not.toContain('sk-super-secret');
  });

  it('dry-run says probing is skipped (no network)', () => {
    const text = buildSetupLines(cfg(), {}, { dryRun: true }).join('\n');
    expect(text).toContain('dry-run');
    expect(text).toMatch(/no request|not probed|skipped/i);
  });
});

describe('process --setup: end-to-end zero-write', () => {
  const homes: string[] = [];
  const prevHome = process.env.OMEM_HOME;
  afterEach(() => {
    while (homes.length) cleanupHome(homes.pop()!);
    if (prevHome === undefined) delete process.env.OMEM_HOME;
    else process.env.OMEM_HOME = prevHome;
    vi.restoreAllMocks();
  });

  function isolated(): string {
    const home = makeHome();
    homes.push(home);
    // 沙盒全部采集器根，避免扫到本机真实 ~/.claude 等。
    saveConfig(home, isolateAllCollectors(defaultConfig()));
    // cmdProcess → openCtx 读 OMEM_HOME；只建目录不设环境变量会落到 ~/.omem。
    process.env.OMEM_HOME = home;
    return home;
  }

  function knowledgeSnapshot(home: string): string {
    const dir = join(home, 'knowledge');
    if (!existsSync(dir)) return '(absent)';
    return readdirSync(dir, { recursive: true }).join('|');
  }

  it('leaves config.toml byte-identical and knowledge untouched', async () => {
    const home = isolated();
    const configPath = files.config(home);
    const before = readFileSync(configPath, 'utf8');
    const knowledgeBefore = knowledgeSnapshot(home);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const code = await cmdProcess({ _: [], flags: { setup: true, 'dry-run': true } });
    expect(code).toBe(0);
    expect(log).toHaveBeenCalled();
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(knowledgeSnapshot(home)).toBe(knowledgeBefore);
  });

  it('never prints a key value to stdout', async () => {
    isolated();
    const prev = process.env.OMEM_API_KEY;
    process.env.OMEM_API_KEY = 'sk-end-to-end-secret';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await cmdProcess({ _: [], flags: { setup: true, 'dry-run': true } });
      const printed = log.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(printed).not.toContain('sk-end-to-end-secret');
    } finally {
      if (prev === undefined) delete process.env.OMEM_API_KEY;
      else process.env.OMEM_API_KEY = prev;
    }
  });
});
