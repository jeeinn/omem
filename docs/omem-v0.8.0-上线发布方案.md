# omem v0.8.0 上线发布方案

> 日期：2026-12-28 ｜ 基线：`0b80e6b`（`main`，PR #13 已合并）加上尚未提交的发布准备
> 性质：**方案与内容准备，零发版动作**。commit / push / tag / npm publish / GitHub Release
> 均须逐项单独授权。本文件只列顺序与命令，未执行提交、打 tag、推送或发包。

## 一、版本判定：`0.8.0`

上一次发版 `v0.7.0`（2026-12-02）之后，`main` 从 `v0.7.0` 走到 `0b80e6b`。其中有检索排序口径变化、新的冷启动引导，以及去掉人工审核待办：

| 提交 | 内容 | 类型 |
| --- | --- | --- |
| `5ef0c30` `18953da` `2fe73ea` | 检索排序改为 idf 加权（BM25 `b = 0`）× 置信度乘子 | **排序行为变化** |
| `18de97d` `d4282b3` `70389b9` | sync 建议查询、零命中引导、快速开始重排、`process --setup`、PROCESS.md 冷启动句 | feat |
| `89b8d5f` | 建议短语去掉开关、年份、UUID 等噪声 | fix |
| `29861aa` | 建议短语过滤脱敏残留；空目录不再算已初始化；文档与可移植测试对齐 | fix |
| `5c85074` | 论文对照的离线记忆评测 | test |
| `eca857c` | 英文 OR 回退忽略虚词；冷却条目标注；clone 后备份身份；LongMemEval 子集 | feat + fix |
| `70c3747` `ca3d88b` `1aec3e4`（PR #13，合并提交 `0b80e6b`） | 写入即生效：去掉默认审核队列与 `review --ui`，并删除 `applyAssent` 与归档的 review-ui 设计文档 | **命令面不兼容变化** |

**不选 `0.7.1`**：默认检索顺序变了，英文 OR 回退的命中集合也可能变，并且新增了 `process --setup`。`omem review` 不再输出待办队列，`review --ui` 已删除，这也是不兼容变化。`docs/omem-v0.8.0-检索排序改造.md` 与 CHANGELOG 原先的 Unreleased 说明也把这次排序改造指向 `0.8.0`。按仓库约定（0.x 的 minor 可含不兼容变更），把排序变化装进 patch 会误导升级者。选 `0.8.0`。

## 二、发布内容

相对 `v0.7.0`，已提交部分是 66 个文件（含 PR #13）。发布准备另外改了版本号、CHANGELOG、README，并新增本文件。

**新增能力**
- `omem sync` 的 Next 段给出本批用户原话里可逐字命中的建议查询。
- 检索零命中时给出查原文、当场记住、蒸馏三个出口。
- `omem process --setup` 只读打印可选模型配置，不写配置、不跑加工。
- `PROCESS.md` 头部说明：sync 只采原文，没蒸馏的会话搜不到活文档。
- 离线评测：`npm run eval:paper-memory`、`npm run eval:longmemeval`。

**行为变化**
- 默认排序改为 idf 加权得分 × 置信度乘子。命中集合与 `matched` 计数不变，顺序可能变。
- 英文多词 OR 回退忽略 `use`、`the` 这类虚词。中文回退不变。
- 冷却条目仍在默认检索中，标注改为 `cooled (older note, lower search weight)`。
- 只有目录、没有 `config.toml` 的 `OMEM_HOME` 会提示先 `omem init`。
- 写入即生效：`omem review` 无参数时只说明纠正入口，不再打印 `Pending N`。删除 `review --ui`（及 `--no-open` / `--port` / `--timeout`）和队列参数 `--all` / `--pending` / `--source` / `--topic`。保留 `--confirm`、`--dismiss`、`--stale`、`--gc`。不把未过目条目自动升到 0.9。

**修复**
- 建议短语不再给出命令行开关、纯数字、UUID、脱敏残留。
- clone 下来的数据仓缺少 git 身份时，backup 的 pull / push 会补仓库级身份，冲突不再因为自动提交失败而丢失。

## 三、升级注意

1. 同一查询的结果顺序可能和 `0.7.0` 不同。需要旧顺序时，可安装 `@jeeinn/omem@0.7.0`。
2. 英文弃权类查询不再因为虚词召回弱相关记忆。
3. 依赖旧冷却文案 `not reviewed (cooled)` 的脚本需要改看 `cooled (older note, lower search weight)`。
4. 脚本如果把「目录存在」当成「已经 init」，现在会收到未初始化提示。
5. 依赖 `omem review` 输出 `Pending N`，或调用 `omem review --ui` / `--pending` 的脚本会失效。改为 `omem search`、读 `MEMORY-INDEX.md`，或用 `omem doctor` / `omem verify` 看异常。

## 四、前置清单

1. ☐ 发布准备已写好，但尚未提交。工作区因此不是干净的。
2. ☑ `package.json` = `0.8.0`；`package-lock.json` 两处 version 同步。
3. ☑ `CHANGELOG` 的 `[Unreleased]` 已空、`[0.8.0]` 章节与 compare 链接就位。
4. ☑ `README` 当前版本与升级提示指向 `0.8.0`，并保留「权威测试说明」。
5. ☑ 合并 PR #13 并恢复发布准备后重跑：`npm test` 103 个文件 / 979 例通过；`npm run smoke` 93/0；`eval:paper-memory` 21 例、失败 0；`eval:longmemeval` 非弃权会话 Recall@5 为 18/18。这不是官方 LongMemEval 成绩。
6. ☑ `node scripts/release-check.mjs --no-tag` 通过。`npm pack --dry-run` 共 79 个文件，只有 dist / bin / README / NOTICE / LICENSE / package.json。比合并前的 83 个少，是因为 `review --ui` 的实现已删除。
7. ☐ `npm whoami --registry=https://registry.npmjs.org` 返回 401 Unauthorized。发布前需要重新登录 npm。本次没有发包。
8. ☐ **先提交，再 push，再 tag**：`release:check` 依赖 `git describe --tags --exact-match`，tag 与 HEAD 必须同点，tag 之后不得再 commit。

## 五、执行顺序（本轮不执行）

```bash
# 1. 提交发版内容（须用户确认后再做）
git add package.json package-lock.json CHANGELOG.md README.md docs/README.md "docs/omem-v0.8.0-上线发布方案.md"
git commit -m "chore: release 0.8.0"

# 2. push 后再打 tag（顺序不能反；须用户批准）
git push origin main
git tag -a v0.8.0 -m "v0.8.0"
git push origin v0.8.0

# 3. 完整门禁（此时 tag 已就位，release:check 才能通过）
npm run release:check

# 4. 发包（须用户批准；prepublishOnly 会再跑 build + test + release:check）
npm publish --otp=<code> --registry=https://registry.npmjs.org

# 5. GitHub Release（须用户批准）
gh release create v0.8.0 --title "v0.8.0" --notes-file <(sed -n '/## \[0.8.0\]/,/## \[0.7.0\]/p' CHANGELOG.md)
```

## 六、回滚

| 阶段 | 动作 |
| --- | --- |
| 只打了 tag、未发包 | `git push --delete origin v0.8.0 && git tag -d v0.8.0` |
| 已发包、发现严重缺陷 | `npm deprecate @jeeinn/omem@0.8.0 "<原因>"`，再发 `0.8.1`；不回退 tag（tag 是不可变指针） |
| 需要用户降级 | 安装 `@jeeinn/omem@0.7.0`，回到旧的检索排序 |

## 七、发布后验证（在**已安装的包**上，不是本地 dist）

1. `npm view @jeeinn/omem version` → `0.8.0`；`npm view @jeeinn/omem dist-tags` → `latest: 0.8.0`。
2. 新机器 `npm i -g @jeeinn/omem@0.8.0`，`omem --version` 应显示 `0.8.0+<commit>`。
3. `omem init` 到临时目录 → `omem add` / `search` / `verify` / `doctor` 各跑一次。
4. `omem process --setup` 应只打印向导，不改 `config.toml`。