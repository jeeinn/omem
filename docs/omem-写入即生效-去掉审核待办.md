# 写入即生效：去掉人工审核待办

> 状态：**已实施**（决定文档先于代码提交；未发版）
> 定性：去掉「人必须逐条过目才能放心用」的待办形态；信任继续用证据分数，不伪造人工确认
> 范围：`omem review` 默认队列与 `review --ui`；不改评分阶梯，不回写历史 0.9，不发版

## 1. 背景

用户跑 `omem review --ui` 后，待处理项过多，不愿意逐条审核。这不是单次积压，而是队列规则与「写入后仍算待办」叠加的结果。

本机记忆库只读统计（**动机证据，不改用户数据仓**）：

| 口径 | 数量 |
| --- | --- |
| `knowledge/` 文件 | 743 |
| active | 740 |
| 未过目的 active（`confirmations === 0`） | 706 |
| 默认 review 队列 | 300（全部 `source=llm`） |
| 队列中 confidence 0.35 且 `ungrounded` | 246 |
| 队列中 0.55 | 52 |
| 队列中 0.65 | 2 |
| 已人工过目的 active | 34 |

默认队列规则在 `src/commands/review.ts` 的 `inReviewInbox`：未过目且 `active`，并且是近 14 天写下的，**或者** `confidence <= 0.35` / 带 `ungrounded`。低置信条目不会因为变旧而离开队列，因此 0.35 会长期占满默认页（终端默认只展示 10 条，`--ui` 则整页甩）。

现行产品叙事里，「过目」既是提分到 0.9，又是消化待办。待办一长，人就停用整条审阅路径；分数本身（0.35 / 0.55 / …）本来已经在检索排序里起作用，却被「还没过目」二次挡住了使用意愿。

## 2. 决定

1. **写入即生效。** 新记忆与已有的未过目记忆都不再进入待处理列表；检索照常使用它们（含 0.35 / `ungrounded`，排序靠后）。
2. **不要自动把未过目条目升到 0.9。** 0.9 表示人看过正文，不是「内容正确」。去掉人审待办以后，不伪造这个状态。信任继续用现有证据分数：对不上原文约 0.35，锚上用户原话从 0.55 起，自动上限 0.80。分数影响排序，不决定记忆能不能留下。
3. **0.35 / `ungrounded` 条目保留**，只是排序靠后。以后若能对上会话原文，沿用现有重评分（`rescoreOnDedup`）自动抬高，不必等人。
4. **备份冲突、引文核对这类异常**继续由 `omem doctor` 与 `omem verify` 报告，不要重新做成审核队列。
5. **归档与冷却**留作主动纠正错误的命令。去掉 `omem review --ui` 与默认审核队列。已经人工确认过的条目保留原来的 0.9，不回写历史。
6. **「自动通过」**的意思是：不用确认也能用，不是全部标成人工确认。

## 3. 不做什么

| 不做 | 理由 |
| --- | --- |
| 批量/静默把 `confirmations` 写成 >0 或 `confidence` 写成 0.9 | 伪造「人看过」；与决定 2、6 冲突 |
| 删掉或重写历史已过目条目的 0.9 / `confirmations` / `last_confirmed` | 决定 5：不回写历史 |
| 自动删除或自动归档低置信条目 | 非协商：永不自动删除；低分只降权 |
| 用新的「质量队列 / 异常队列」替代审核待办 | 决定 4：异常归 doctor / verify |
| 改证据阶梯数值（0.35 / 0.55 / 印证 / 0.80 / 0.90） | 本次只改「要不要排队等人」 |
| 改检索公式（idf × confidence） | 不在范围；低分靠后已由现有排序承担 |
| 发版、打 tag、bump 发布版本号 | 用户明确禁止；只落 Unreleased 与代码 |

## 4. 对命令与页面的影响

### 4.1 去掉

| 入口 | 现状 | 本次 |
| --- | --- | --- |
| `omem review`（无参数） | 打印默认待办队列（最多 10 条） | **不再列待办**；改为说明纠正入口（见下）或直接 Usage |
| `omem review --all` / `--pending` / `--source` / `--topic` | 队列筛选与加长展示 | **删除这些队列旗标**（或改为报 UsageError） |
| `omem review --ui` 及 `--no-open` / `--port` / `--timeout` | 本地浏览器批量过目 | **删除**；`src/web/`、`src/commands/review-ui.ts` 一并移除（`tsc` 包内不再带页面模板） |

### 4.2 保留（主动纠正 / 可选过目）

| 入口 | 作用 | 备注 |
| --- | --- | --- |
| `omem review --dismiss <topic>` | 归档（可逆） | 纠正「这条不该留在默认检索」 |
| `omem review --stale <topic>` | 冷却（检索 ×0.5） | 纠正「这条过时但仍可搜」 |
| `omem review --gc [--days N]` | 按未确认天数批量标 stale | 仍只标记、不删除 |
| `omem review --confirm <topic[,…]>` | 显式过目 → 0.9 | **可选**，不再由队列驱动；不自动调用 |
| `omem review <topic>` | 打开单条正文 | 保留，便于人决定 dismiss/stale/confirm |
| `memory_feedback`（`OMEM_MCP_TOOLS=feedback`） | 确认刷新 | 可选工具，语义不变；不是默认待办 |

无参数的 `omem review` 应引导到上述纠正命令，而不是空队列文案假装「审完了」。

### 4.3 不变

- `omem doctor` / `omem verify`（含 `--quotes`）：报告冲突、账本偏差、引文覆盖；不写入、不做队列。
- 写入路径：`omem add` / `save_memory` / `omem process` 的落盘与评分。
- 去重补分：同正文 + 更高证据分 → 只升不降，不等人。
- MCP 默认工具面：仍无盖章通道。

## 5. 兼容与迁移

| 场景 | 行为 |
| --- | --- |
| 已有 `confirmations > 0` 且 confidence 0.9 的条目 | **原样保留**，不扫库改写 |
| 未过目的 0.35 / 0.55 / … | 继续可检索；不再出现在 review 待办（因为待办没了） |
| 脚本依赖 `omem review` 解析 `Pending N` | **破坏性**：输出不再是队列；应改为 `omem search` / 读 `MEMORY-INDEX.md` / `doctor` |
| 脚本调用 `omem review --ui` | **破坏性**：旗标移除，UsageError |
| 本机已开着的 `--ui` 进程 | 升级后不再提供该命令；旧进程与本次无关 |
| `assent`（未展开正文的 UI 降级确认） | 仅服务 `--ui`；随 UI 删除调用方。**已删除** `applyAssent` / `ASSENT_CAP` / `ReviewAction='assent'` / `requireReadForReview`，**不得**改成静默提分到 0.8 的新入口 |
| 文档手册里「Agent 帮你过目队列」流程 | 改为：检索用现有分数；错了再 `--dismiss` / `--stale`；真要盖章再显式 `--confirm` |

升级无需数据迁移、无需 `omem init --force`。唯一用户可见变化是命令面与文档口径。

## 6. 实施清单（决定之后才开工）

1. 改 `src/commands/review.ts`：去掉 `inReviewInbox` / 默认队列 / `--pending` / `--ui` 分支；保留 confirm / dismiss / stale / gc / 单 topic 展示。
2. 删除 `src/commands/review-ui.ts`、`src/web/*` 及仅服务 UI 的装配。
3. 更新 `src/cli.ts` usage、过程收尾里指向「去 review 看重复」且已过时的文案（跨项目跳过等已分流的保持）。
4. 更新 `README.md`、`AGENTS.md`、`ARCHITECTURE.md`、`CHANGELOG.md`〔Unreleased〕、`docs/README.md`、人工核实手册与手动测试指南中过时的队列 / `--ui` 叙述。
5. 测试：重写或删除 `tests/unit/review-queue.test.ts`、`review-server.test.ts`、`review-data.test.ts`；收紧 `docs-consistency` / `run-summary` / `search-format` 等对 `--ui` / `--pending` 的断言；保留 lifecycle 里 confirm / dismiss / stale / gc 的钉住。
6. 跑相关单测与全量 `npm test`；涉及 MCP/CLI 面时跑 `npm run smoke`。**测试通过后再开 PR**；不合并、不打 tag、不发 npm。

## 7. 验收口径

- 隔离库写入若干未过目条目后，`omem review` **不**打印 `Pending N` 列表；`--ui` / `--pending` 不可用。
- `omem search` 仍能命中 0.35 与 0.55 条目；低分不排在同等词频的高分之前（既有排序）。
- `omem review --confirm` 仍可将单条提到 0.9；既有 0.9 条目 frontmatter 未被批量改写。
- `omem review --dismiss` / `--stale` / `--gc` 行为与现网一致（只标记 / 归档，不硬删）。
- `omem doctor`、`omem verify` 仍只报告。
- 版本号保持开发中的现行值（不借本次改动发版）。
