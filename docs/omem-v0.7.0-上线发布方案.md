# omem v0.7.0 上线发布方案

> 日期：2026-12-02 ｜ 基线：`2f4fc23`（`main`，PR #7 已合并）
> 性质：**方案与内容准备，零发版动作**。commit / push / tag / npm publish / GitHub Release
> 均须逐项单独授权；本文件只列顺序与命令，未执行任何一步。

## 一、版本判定：`0.7.0`

上一次发版 `v0.6.0`（2026-11-23，`9feeaec`）之后合并了四个 PR，其中两个是功能、一个是工具契约变化：

| PR | 内容 | 类型 |
| --- | --- | --- |
| #4 | `omem search` 多词查询改部分匹配；空查询不再谎报「每个词都要命中」 | feat + fix |
| #5 | `save_memory` 收窄为「当场记住」，不再吸收会话 | **行为/契约变化** |
| #6 | Cursor 项目指纹 + topic 词表收束（跨项目只给名字、硬跳过复用） | feat |
| #7 | 派生视图幂等化、队列与清单同口径、刷新唯一入口、跳过可观测 | fix + feat |

**不选 `0.6.1`**：`save_memory` 的参数语义变了（仍接受 `session_id` / `evidence`，但忽略并回执说明），
`PROCESS.md` 待办口径与 `MEMORY-INDEX.md` 格式也变了。按仓库约定（0.x 的 minor 可含不兼容变更），
把四处行为变化装进 patch 会误导升级者。选 `0.7.0`。

## 二、发布内容

规模：`v0.6.0..HEAD` 共 **55 文件 / +1937 −493**；测试 97 文件 / 926 例；smoke 93/0。

**新增能力**
- 检索：空格多词查询部分匹配（`健康 膝盖` 不再 0 命中），全词命中仍排他。
- 加工：Cursor 项目指纹（目录名反解 cwd → git remote 哈希），跨项目词表只给名字。
- 诊断：`omem doctor` 新增 `Views`（引用悬空 / 加工无记账）与 `Derived`（派生视图仍被跟踪）两项。
- 观测：跨项目撞名单独计数 `foreign_skipped`，审计事件 `cross-project-topic-reused`。

**行为变化**
- `save_memory` 只记结论（0.9），不碰会话归属；`session_id` / `evidence` 被忽略并说明。
- `PROCESS.md` 的待办判据与队列合并：`api_state: ok` 且哈希/版本匹配的会话退出待办。
- 自动抽取路径去重命中时补记 `source_sessions`（正文、分数、证据不动）。
- `MEMORY-INDEX.md` 去时间戳、时效列改绝对日期，内容不变不写盘。
- 视图刷新收口到 `refreshViews`：`redact`、MCP 对账后待办一起重算。
- 清单降级日志只在级别变化时记一条。

**修复**
- 空转 `process` 整篇重写热层（36+/36− 的噪音提交）。
- 2/38 已加工会话永久挂在待办。
- `redact` / 外部删除后待办不回流。
- 空查询误报「每个词都要命中」。

**文档与不变量**
- `AGENTS.md` 新增 4 条：单一「已吸收」定义、主题元数据单一来源、映射变化双刷、其他项目 topic 只是名字。
- `CHANGELOG` 补齐每次行为变化的代价；`README` 补 Cursor 三类解不出指纹的目录与 `foreign_skipped`。
- 策略文档 S1–S6 全部标为完成，§7 三个开放问题给出裁决（不建 `merge-topic`、升版条件、PROCESS.md 脱钩但不自动执行）。

## 三、升级注意（与 CHANGELOG 的 `[0.7.0]` 一节一致）

1. `save_memory` 不再吸收会话——依赖旧行为的 Agent 提示词要改，整理会话用 `omem process`。
2. `PROCESS.md` 待办会立刻变短（本机库 −2），不是丢会话。
3. `MEMORY-INDEX.md` 升级后首轮整篇改写一次，之后只在内容变化时写。
4. 跨项目撞名的结论会被跳过；要写就 `omem add --topic`，或先归档原文档。

## 四、前置清单

1. ☐ 工作区干净；`main` 与 `origin/main` 同点。
2. ☐ `package.json` = `0.7.0`；`package-lock.json` 两处 version 同步（已改）。
3. ☐ `CHANGELOG` 的 `[Unreleased]` 已空、`[0.7.0]` 章节与 compare 链接就位（已改）。
4. ☐ `README` 当前版本与升级提示指向 `0.7.0`（已改）。
5. ☐ `npm test`（97 文件 / 926 例）与 `npm run smoke`（93/0）全绿。
6. ☐ `npm pack --dry-run` 只列 dist / bin / README / NOTICE / package.json，无 tests / docs / src 残留。
7. ☐ `npm whoami --registry=https://registry.npmjs.org` 验登录态；OTP 可用。
8. ☐ **先 push 再 tag**：`release:check` 依赖 `git describe --tags --exact-match`，tag 与 HEAD 必须同点，tag 之后不得再 commit。

## 五、执行顺序（本轮不执行）

```bash
# 1. 提交发版内容（版本号 + 三份文档）
git add package.json package-lock.json CHANGELOG.md README.md docs/README.md docs/omem-v0.7.0-上线发布方案.md
git commit -m "chore: release 0.7.0"

# 2. push 后再打 tag（顺序不能反）
git push origin main
git tag -a v0.7.0 -m "v0.7.0"
git push origin v0.7.0

# 3. 完整门禁（此时 tag 已就位，release:check 才能通过）
npm run release:check

# 4. 发包（prepublishOnly 会再跑 build + test + release:check）
npm publish --otp=<code> --registry=https://registry.npmjs.org

# 5. GitHub Release
gh release create v0.7.0 --title "v0.7.0" --notes-file <(sed -n '/## \[0.7.0\]/,/## \[0.6.0\]/p' CHANGELOG.md)
```

## 六、回滚

| 阶段 | 动作 |
| --- | --- |
| 只打了 tag、未发包 | `git push --delete origin v0.7.0 && git tag -d v0.7.0` |
| 已发包、发现严重缺陷 | `npm deprecate @jeeinn/omem@0.7.0 "<原因>"`，再发 `0.7.1`；不回退 tag（tag 是不可变指针） |
| 需要用户降级 | README / Release 说明写清 `npm install -g @jeeinn/omem@0.6.0` 与 `MEMORY-INDEX.md` 格式会回退（内容不变，只是时间戳恢复） |

## 七、发布后验证（在**已安装的包**上，不是本地 dist）

1. `npm view @jeeinn/omem version` → `0.7.0`；`npm view @jeeinn/omem dist-tags` → `latest: 0.7.0`。
2. 新机器 `npm i -g @jeeinn/omem@0.7.0`，`omem --version` 应显示 `0.7.0+<commit>`。
3. `omem init` 到临时目录 → `omem add` / `search` / `verify` / `doctor` 各跑一次，确认 `Derived` 与 `Views` 两行存在。
4. MCP 侧：`omem serve` 握手 + `save_memory` 回执应包含「does not absorb sessions」。
5. 现有库升级路径：`omem verify` 后 `MEMORY-INDEX.md` 只改一次；`omem doctor` 不应出现 `view_refresh_failed`。
