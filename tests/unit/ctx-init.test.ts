// openCtx 冷启动契约：空目录 ≠ 已初始化；须有 config.toml（omem init 写出）。
import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCtx, isStoreInitialized } from '../../src/core/ctx.js';
import { makeHome, cleanupHome } from './helpers.js';
import { UsageError } from '../../src/core/util.js';

describe('openCtx cold-start contract', () => {
  const prev = process.env.OMEM_HOME;
  const trash: string[] = [];

  afterEach(() => {
    if (prev === undefined) delete process.env.OMEM_HOME;
    else process.env.OMEM_HOME = prev;
    while (trash.length) {
      const d = trash.pop()!;
      try {
        cleanupHome(d);
      } catch {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it('treats a missing home as not initialized', () => {
    const missing = join(tmpdir(), `omem-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    process.env.OMEM_HOME = missing;
    expect(isStoreInitialized(missing)).toBe(false);
    expect(() => openCtx()).toThrow(UsageError);
    expect(() => openCtx()).toThrow(/does not exist/);
  });

  it('treats an empty directory without config.toml as not initialized', () => {
    const empty = mkdtempSync(join(tmpdir(), 'omem-empty-'));
    trash.push(empty);
    // 只 mkdir，不写 config.toml——模拟「OMEM_HOME 指到了空文件夹」。
    mkdirSync(join(empty, 'knowledge'), { recursive: true });
    process.env.OMEM_HOME = empty;
    expect(isStoreInitialized(empty)).toBe(false);
    expect(() => openCtx()).toThrow(UsageError);
    expect(() => openCtx()).toThrow(/config\.toml/);
  });

  it('accepts a home created by makeHome / omem init (has config.toml)', () => {
    const home = makeHome();
    trash.push(home);
    process.env.OMEM_HOME = home;
    expect(isStoreInitialized(home)).toBe(true);
    const ctx = openCtx();
    expect(ctx.home).toBe(home);
    ctx.index.close();
  });
});
