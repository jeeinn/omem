# omem 派生视图维护策略与加工链路一致性（下一阶段优化方向）

> 日期：2026-12-02 ｜ 基线：`f754d0e`（PR#6 已合并，工作区干净）
> 来源：两轮只读评审——① topic 词表 / 项目指纹收束；② `MEMORY-INDEX.md` 与 `PROCESS.md` 的维护策略
> 性质：**开工依据草案**，只列问题、判据与方案，不含已实施改动。版本号以发版时 `package.json` 为准（暂记 v0.6.1）。

## 实施状态

| 阶段 | 议题 | 状态 | 验证 |
| --- | --- | --- | --- |
| M1 | S1 幂等化 | **已完成**（`3c6b9a5`） | 全量 93 文件 / 900 例通过；`eval:search` 8/8、`eval:capability` PASS、`eval:quotes` PASS；smoke **93/0**；`lifecycle.test.ts` 12/12（空转不写盘、mtime 不变、写台账为空、绝对日期）；`api-docs.test.ts` 21/21（含「0 文档不重写热层」端到端） |
| M2 | S3 判据统一 + S5 字段统一 | **已完成**（`94c16bd`） | 全量 95 文件 / 912 例通过；smoke **93/0**；新增 `dedup-session-reference.test.ts` 4/4、`topic-snapshot.test.ts` 4/4、`guide-queue.test.ts` 9/9（含 api_state / 哈希 / prompt 版本三条边界） |
| M3 | S2 刷新入口 | **已完成**（`0b79e26`） | 全量 97 文件 / 923 例通过；`view-refresh.test.ts` 6/6（双刷、redact 回流、MCP 对账删文件后回流、dangling / unaccounted / 闭合）；`degrade-log.test.ts` 4/4（同级不重记、跨级各记、恢复也记、状态丢失宁可重记）；`doctor.test.ts` 4/4 |
| M4 | S4 可见性 + S6 文档收口 | **已完成**（`1620d20`） | 全量 97 文件 / 924 例通过；跨项目跳过分列计数与独立事件（`api-docs.test.ts` 断言 `skippedForeignTopic` + 事件字段）；收尾提示分流（`run-summary.test.ts`） |

**探针红项已结清（`4784efc`，与 S1 分开提交）**：`tests/mcp-probe.mjs` 的四个补分检查在 `f754d0e` 基线上同样失败——PR#5 把 `save_memory` 收窄为「topic + content」之后，探针仍传 `session_id` / `evidence`，0.35 基线那条永远对不上。补分（0.35 → 0.55）仍由 `dedup-rescore.test.ts` 经 `commitEntry` 覆盖；探针改为断言「显式记住写入 0.9、忽略 session_id / evidence、相同正文只是普通去重、落盘不带 session_id」。

## 0. 结论先行

第一轮评审的 P1 已在 PR#6 落地（无指纹会话不注入词表、跨项目 slug 硬跳过、词表与会话全文去重、上限 80、盘符大小写归一）。**本文件只处理仍未解决的问题**，共 6 个议题，收敛为两条主线：

- **主线 A｜派生视图的可预测性**（S1–S3）：`MEMORY-INDEX.md` 与 `PROCESS.md` 现在"每次都重写、口径却不同"，导致噪音提交、视图滞后、会话永久挂在待办里。执行顺序 **S1 → S3 → S2**：S1 有现成证据、无依赖，先做；S2 必须等 S3，否则会把「已吸收」的错误口径固化进每一次刷新。
- **主线 B｜加工链路的可见性**（S4–S6）：跨项目跳过的内容去了哪里、"已加工"到底以什么为准、同一份主题集合在两边字段为何不一致。

三条红线（本阶段不破）：不新增第四份 topic 视图；不引入常驻 daemon；不允许自动删除会话行或记忆。

**修订记录**：2026-12-02 第三轮——§7 三个开放问题已裁决（7.1 不建合并通道、7.2 升版条件、7.3 脱钩但不自动执行），M4 补 `Derived` 检查。第二轮评审批次——S1 提到 M1；S3 影响与验收改写（不再断言 Agent 会自行吸收）；S2 的一致性检查由 mtime 比较改为集合比较，`review --confirm` 一条降为条件成立；S5 由"性能"改为"字段统一"并退出 M1；S6 修正读者描述与 `.gitignore` 引用。

## 1. 实测基线（2026-12-02，真实仓 `~/.omem`）

| 指标 | 数值 | 说明 |
| --- | --- | --- |
| knowledge 文档 | 125 份 / active 122 / stale 1 / archived 0 | `listEntries` 口径 |
| MEMORY-INDEX | 79 行 / 21.8 KB | 显示 73 条 + `…49 more not shown` |
| PROCESS.md | 44,997 B | 预算 45,000，已打满；窗口 5 组 / 615 会话，另 83 组未进窗口 |
| 加工队列 | pending 1216（`--limit` 默认 20） | 与 PROCESS.md 头部隐含的 1,190 不同源；差额里含 S3 的 2 条漂移，其余为隔离/折叠口径 |
| 已加工会话 | 38 条 `api_state: ok`，其中 **2 条未被任何文档引用** | S3 的直接证据 |
| 空转提交 | `bd24934`「process 1 session(s), 0 document(s)」→ `MEMORY-INDEX.md` 36+/36− | S1 的直接证据 |

## 2. 职责边界（后续所有改动的判据）

| 维度 | MEMORY-INDEX.md | PROCESS.md |
| --- | --- | --- |
| 定位 | L0 热层（`lifecycle.ts:277`） | L1 待办与主题词表（`guide.ts:188` 起） |
| 读者 | 人；`omem context --for` 的输入（`export.ts:48`） | 人看进度；Agent 只在确认"有没有待办"时读，且 `instructions.ts:32` 明确要求它**不得自行整理这份清单**（写入只由用户跑 `omem process`，或用户显式 `omem add`） |
| 内容 | 仅 active，按 confidence / last_confirmed 排序取前约 74；有标题与 tags | 未吸收会话（按 project 分组，5 组窗口）+ 全部 active topic 名；无正文 |
| 上限 | 硬 80 行 | 45 KB 字节预算，超限按三级降级并留标记 |
| 版本控制 | 入库 | 用户数据仓的 `.gitignore` 内（`sync/git.ts` 的 `DATA_GITIGNORE`），但仍是历史已跟踪文件 |
| 判据 | 这份记忆是什么 | 还有哪些会话没吸收、库里已有哪些 topic 名 |

**归口规则**：把结论写进 PROCESS.md、把待办写进 MEMORY-INDEX，两者都禁止——前者会被读成事实且不入版本历史，后者会挤掉热层里最该被看见的记忆。`## Topics` 段是**词表**，服务 `omem process` 的抽取与用户显式写入，不是"Agent 按清单逐条写回"的入口（那是 v0.6 之前的模型，`save_memory` 已收窄为当场记住）。

## 3. 议题清单

| # | 议题 | 严重度 | 主文件 |
| --- | --- | --- | --- |
| S1 | `MEMORY-INDEX` 非幂等，空转也产生提交 | P1 | `core/lifecycle.ts`、`process/pipeline.ts` |
| S2 | 视图刷新覆盖不全（redact / catch-up / review） | P1 | `commands/redact.ts`、`mcp/server.ts`、`core/lifecycle.ts` |
| S3 | "已吸收"两套判据，导致会话永久挂在待办 | P1 | `process/guide.ts`、`core/commit.ts` |
| S4 | 跨项目复用被跳过后的去向不可见 | P2 | `process/pipeline.ts`、`commands/process.ts` |
| S5 | topic 快照字段分叉（两份实现） | P2 | `process/pipeline.ts`、`process/guide.ts` |
| S6 | 文档与口径缺口（词表语义、prompt 版本策略） | P3 | `AGENTS.md`、`CHANGELOG.md`、`README.md` |

---

### S1｜`MEMORY-INDEX` 非幂等，空转也产生提交

**现象**：`finish()` 无条件调用 `generateMemoryIndex`（`pipeline.ts:570`），而该文件头部写 `Generated ${nowIso()}`（`lifecycle.ts:294`），每行还带相对时间（`formatStaleness`，`lifecycle.ts:17`：`recorded 13 hours ago`）。任何一次重建都会让几乎每一行变化。

**证据**：真实提交 `bd24934` 的 diff 全部来自这两处，文档数为 0。

**影响**：① git 历史被时间戳切碎，`git log -- MEMORY-INDEX.md` 失去可读性；② 无法用 diff 判断"记忆有没有变"；③ `context --for` 的导出快照与本体之间没有可信的变更信号。

**顺序**：S1 无依赖、证据现成，排 M1。**只改日期不够**——`sync` / `process` 收尾仍会无条件重建（`pipeline.ts:113,570`），门控必须与去时间戳同批落地。

**方案（推荐 C）**：
- A：删除 `Generated` 行，相对时间改绝对日期（`YYYY-MM-DD`）。改动最小，但丢失"多久没看过"的直观性。
- B：保留相对时间，改为按内容门控：`written > 0 || 有 rescore || review 决策 > 0` 才重建。先例已在仓库里（`mcp/server.ts:22,36`、`lifecycle.ts:113,265` 都是 `>0` 才重建）。
- **C：A + B**。门控负责"不该写就不写"，确定性负责"写了也只因内容不同"。头部改为 `active N / stale M / archived K`，相对时间列改为绝对日期，`omem search` 侧保留相对表述（它不落盘，不受影响）。

**实施（M1 已完成）**：
- `indexStaleness()` 取代 `formatStaleness` 的落盘用法：`— reviewed 2026-11-06` / `— not reviewed`。stale、archived 的措辞不进本文件——热层只列 active，那两种状态在这里渲染不到（`formatStaleness` 原样保留给 search / review / MCP）。
- 头部去掉 `Generated <ts>`，只留 `active N / stale M / archived K`。
- 门控不做在 `finish()` 上，而是 `generateMemoryIndex` 内部**比较字节**后再 `atomicWrite`：所有调用方（`sync` / `process` / `commitEntry` / `verify` / MCP catch-up）自动受益，也避免漏掉 rescore 这类"改了 frontmatter 但没进 `written`"的写入。代价是仍会渲染一遍（约 33 ms / 123 份文档），换取判据只有一个。

**验收**：① 连续两次 `omem process`（第二次无待办）后 `git status` 干净；② 新增一条记忆后 diff 只含内容相关行（新条目 + 头部计数），不出现全员时间戳改写；③ `verify` 重复执行幂等；④ 空转运行不写盘、写台账为空（`lifecycle.test.ts`、`api-docs.test.ts` 已覆盖）。

**风险**：`formatStaleness` 被 `search` / `review` / MCP 共用（`tools.ts:483`），改造时不得改变 CLI 输出口径——只在落盘渲染处换格式，不动共用函数。

---

### S2｜视图刷新覆盖不全

**现象**：三类操作会改变"文档 ↔ 会话"映射，却只刷一个视图；第四类只改状态，刷一个就够。

| 操作 | MEMORY-INDEX | PROCESS.md | 后果 |
| --- | --- | --- | --- |
| `redact --yes`（`redact.ts:96,120`） | 重建 | **不刷** | 被删文档引用的会话应回到待办，实际不出现 |
| MCP catch-up 发现文档被外部删除（`server.ts:22,36`） | 重建 | **不刷** | 同上，长驻 server 期间一直不出现 |
| `review --confirm`（`lifecycle.ts:265`） | 重建 | **不刷** | 仅在 `## Topics` 处于 full 列（印 `confidence`）时才可见滞后；实测真实库已降到 compact，**此条当前不成立**，实现前先对渲染 |
| `gc` 标 stale（`lifecycle.ts:113`） | 重建 | 不刷 | **正确**，待办不受影响 |

**影响**：视图之间出现"同一事实两种陈述"。例如 `redact` 删掉一份文档后，它引用的会话本应回到待办，但 PROCESS.md 仍显示已被吸收，直到下一次 `sync` / `process`。

**方案**：
1. 抽出唯一入口 `refreshViews(home, index, config, { reason })`，内部按需重建两个视图，`commitEntry` / `pipeline` / `redact` / catch-up 全部改为调用它（`core` 可依赖 `process/guide.ts`，`guide.ts:1-5` 已说明这条依赖方向是安全的）。`review --confirm` 是否纳入，取决于上表那条是否真的可观测。
2. `doctor` 增加两项**集合检查**（不用 mtime：删掉一份较旧的文档时，最大 mtime 可能一点没变）：
   - 文档里的 `session_id` / `source_sessions` 在磁盘上找不到的（悬空引用）；
   - `api_state: ok` 且 hash 未变、却没有任何文档引用的（加工完成但没记账，即 S3 的漂移）。
   两项都为 0 才算一致；PROCESS.md 是否新鲜，用"这两项为 0 且渲染计数与队列 pending 相符"判定，而不是文件新旧。

**实施（M3 已完成）**：
- `refreshViews(home, index, config, { index, guide })` 落在 `process/guide.ts`，两半都默认刷；`commitEntry` 的三处（written / rescore / reference）、`redact`（两个分支）、MCP `prepareToolCall` 与启动 catch-up 全部改为调用它。`commit` 侧用 `refreshViewsSafely` 包一层 try/catch——此前热层重建没有异常保护，磁盘满时会在"文件已写、索引没刷"的中间态上报失败。
- 渲染逻辑上提为 `buildProcessGuide`（返回 `{ text, counts }`）：`refreshProcessGuide` 与 pipeline 的 `publishGuide` 共用它，因此采集路径现在也会记录降级事件——但只在**降级级别变化**时记一条（`process/degrade-log.ts`，级别存在 `logs/guide-state.json`）。逐轮记会在清单长期顶满预算时退化成心跳。
- `review --confirm` 按上表结论**未纳入**：真实库的 `## Topics` 已降到 compact，不印 `confidence`，纳入只会多一次全量扫描。
- `doctor` 新增 `Views` 检查，底层是 `viewDrift`（`process/guide.ts`）：`dangling`（文档引用但磁盘无此会话）与 `unaccounted`（队列判完成但无引用），列出前 3 个 id 并给出处置提示。判据与视图渲染共用同一批函数，不会出现"体检通过、渲染却不同"。
- **代价要说清**：MCP 对账只要发现任意外部改动（哪怕 Obsidian 改了一个字）就重算整份待办。这是"一次改动、两个视图一致"的必然成本，不是漏判；对账只在检测到变化时触发，不常驻。

**验收**：① `redact` 后 PROCESS.md 立刻出现被释放的会话；② catch-up 删除文档后同上（`view-refresh.test.ts` 有专门的用例）；③ 人为删掉一份文档后，doctor 报出悬空引用与待办回流数，重建后两项归零；④ 连续两轮同级别降级只产生一条 `guide` 日志。

**不做**：不引入 watcher 去轮询这两个文件。

---

### S3｜"已吸收"两套判据

**现象**：
- 队列用 `api_state`（`queue.ts`，写回 `sessions/*.md` frontmatter）。
- PROCESS.md 用"某个文档的 `session_id` / `source_sessions` 是否引用它"（`guide.ts:616`）。

**证据**：38 条 `api_state: ok` 中有 2 条（5%）未被任何文档引用。两条来源都通向"不记账"：纯去重命中在 `commit.ts:639` 直接返回 `deduped`（不改写 `source_sessions`），模型返回 0 份时也不产生任何引用。

**影响**：① 这些会话永久计入 PROCESS.md 的 pending，`omem process` 却再也不会处理它们；② 更麻烦的是**无法区分"已吸收"与"内容被丢弃"**——两者在视图上完全同形。注意 `instructions.ts:32` 已经要求 Agent 不要自行整理这份清单，所以这里不是"Agent 会重复吸收"，而是人看到的待办虚高、且丢没丢判断不了。

**方案**：
- **A′（推荐）**：只在 `process` 路径的去重命中处补记 `source_sessions`（`source: 'llm'`，没有 Agent 回执）。`save_memory` / `omem add` 的去重仍保持"不写盘"——否则会破掉 `save-feedback.test.ts` 里「dedup 说没写且磁盘不变」的契约，而那是 Agent 侧的承诺，不在本次改动范围内。
- **B（兜底）**：`pendingTopics` 的判据额外接受 `api_state: ok` 且 hash 未变的会话，视同已处理。只用于清掉历史数据里的那 2 条，不替代 A′。
- 两者同时实施时，需在 `AGENTS.md` 写明：队列判据（`api_state`）与视图判据（文档引用）不允许长期分叉，否则"加工完成但仍挂在待办"会变成第三种合法状态。

**实施（M2 已完成）**：
- A′ 落在 `core/commit.ts` 的 `referenceOnDedup`：`source !== 'llm'` 直接返回 null；已有该引用也返回 null（不重复写盘）；只改 `source_sessions`，正文/分数/证据/tags 全不动；`CommitResult.referenced` 携带 `{ session_id, applied }`，审计日志 `reason: 'session-reference'`。位于 `rescoreOnDedup` 之后调用，所以补分命中时不会多写一次。
- B 没有新写一套解析：`pendingTopics` 直接复用队列的 `classifySession`（`process/guide.ts` 里以 `classifyQueueSession` 别名引入），`verdict === 'done'` 即视为已处理。这样 **prompt 版本升级会重新排队**、**内容改过（哈希不符）仍是待办**，与 `materializeQueue` 逐字同义。
- `AGENTS.md` 增两条不变量：队列与清单只能有一个「已吸收」定义；主题元数据只能有一个来源。

**验收**：① 新增用例：`process` 路径去重命中（无 rescore）后该 session 从 PROCESS.md 消失，同时 `save_memory` 的 dedup 回执仍为"没写"；② **视图口径**不再把已加工会话算作待办（`api_state: ok` 且哈希/prompt 版本对得上的会话）——注意存量里那 2 条**磁盘上仍无文档引用**，A′ 只保证新增的不会再产生这种形态，清洗历史数据靠 B 的判据兜住；③ 不改变 `dedup-rescore.test.ts` 的四条边界；④ `omem verify` 不能替代 ②，它核对的是置信度账本。

---

### S4｜跨项目复用被跳过后的去向不可见

**现象**：PR#6 让跨项目复用变成硬跳过（`pipeline.ts:444`），内容不落盘，只写一条 `possible-duplicate-topic` 审计日志并 `dupTopics++`。

**影响**：① 摘要行只打印 `written / deduped / failed`，跳过数不进汇总；② `process` 命令末尾的提示是"Possible duplicate topics were logged. Review them with `omem review`"，但这条建议对"跳过"场景是错的——`omem review` 看的是置信度与待办，看不到被跳过的内容；③ 用户会认为"这批跑完了"，实际有结论被丢弃。

**方案**：
1. `RunReport` 增 `skippedForeignTopic` 计数，汇总行分列（与 `deduped` 并列），不混入 `failed`。
2. 审计日志区分两种事件：`near-dup-topic`（原有，建议并入）与 `cross-project-topic-reused`（新，带 `topic / from_project / to_project`）。
3. 末尾提示按事件分流：跨项目跳过时给出"如确属同一主题，请用 `omem add --topic <slug>` 显式写入，或先归档原文档"。
4. 该行为是否应改为"允许合并但需人工确认"，列入 §7 开放问题，本阶段保持硬跳过。

**实施（M4 已完成）**：
- `commitDoc` 改成判别式返回（`written` / `foreign-topic`），跨项目跳过不再借道 `warnDup`——那条通道的语义是「写进去了但值得提醒」，和「没写」不是一回事。
- `RunReport.skippedForeignTopic` 与 `duplicateTopics` 分列；`done` 行与 `omem process` 汇总**只在 >0 时**追加 `foreign_skipped N`，常规运行的输出逐字不变（已有断言依赖这个形状）。
- 审计事件 `cross-project-topic-reused` 带 `topic` / `from_project` / `to_project`；`possible-duplicate-topic` 只剩两种来源：O1 阻塞与近似主题。
- 收尾提示分流：跨项目跳过给 `omem add --topic` 或「先归档原文档」，不再指向 `omem review`。

**验收**：构造两条不同 project 的会话命中同一 slug，断言 ① 汇总含跳过数、② 日志事件名正确、③ 不产生覆盖写入。

---

### S5｜topic 快照的字段分叉

**现象**：
- `pipeline.ts:366 loadActiveTopics`：加工侧快照，**带正文**，有 domain，无 created。
- `guide.ts:117 collectExistingTopics`：清单侧，名字 + confidence + created + project，无 domain，按 created 排序。
- PR#6 之前遗留的 `activeTopicCatalog` 已被合并掉，但前两者仍是两份独立实现。

**影响**：真正的问题是**字段口径分叉**——同一份主题集合，两个消费者对"一条 topic 有哪些属性"的答案不同，后续任何字段（domain、created、confidence）都可能在一边有、一边没有。性能不是问题：`omem process` 一轮扫两次（`loadActiveTopics` 一次 + `publishGuide` 里的 `collectExistingTopics` 一次），66 ms 量级，不构成里程碑，也不该挡在 M1。

**方案**：只统一**字段来源**，不合并两个消费者：
- 抽 `process/topics.ts` 提供带正文的 `TopicSnapshot { topic, domain, project, created, confidence, content? }`，一次扫描后由两边各自投影（顺带少扫一遍，但不以此为目标）；
- `content` 懒读：只有本项目会话需要全文，词表侧永远不需要；
- `guide.ts` 的排序与降级逻辑保持原样，**不要**把"给清单排序的函数"拿来当加工词表——两者的读者与字段诉求不同，合并会把降级阶梯耦合进抽取路径。

**实施（M2 已完成）**：`process/topics.ts` 的 `loadTopicSnapshot` 一次扫描后产出 `{ topic, domain, project, created, confidence, content }`，**内部按 created 从新到旧排序**（词表截断需要一个确定顺序），同 topic 取最新一份（与 `index.findActiveByTopic` 同口径）。`pipeline.ts` 删掉本地 `loadActiveTopics`，`guide.ts` 的 `collectExistingTopics` 退化为字段投影。`content` 不需要懒读——`listEntries` 本来就整篇读文件。

**验收**：① 加工侧快照含 domain 且字段齐全，词表侧字段不变；② 两处 topic 集合与 project 字段完全一致（新增一致性用例）；③ PROCESS.md 的降级阶梯输出逐字节不变；④ 不把"单轮只扫一次"作为门槛。

---

### S6｜文档与口径缺口

1. `AGENTS.md` 尚未写入词表语义：**其他项目的 topic 只给名字、禁止复用，写入侧硬跳过**。这是本轮新增的语义边界，按 AGENTS.md 自己的规矩（"用户可见行为以源码为准，其次 AGENTS.md"）应当补一条不变量。
2. `CHANGELOG` 已写明"不升 `API_PROMPT_VERSION`，已加工会话不会重跑"，但没有说明后果：**存量 122 个 topic 的名字不会被这次改动重新收敛**。建议在 README 的 `omem process` 段落补一句。
3. README 的 collectors 表已更新 Cursor 行，但未说明三类目录名（`…-workspace-json`、`…-cursor-worktrees-…`、`empty-window`）必然解不出指纹、会走 unassigned 分支。`cursor.ts:14-18` 有代码注释，对外文档缺一句。

**实施（M4 已完成）**：
- `AGENTS.md` 增「其他项目的 topic 只有名字，不是写入目标」：说清为何硬跳过、为何与 `duplicateTopics` 分列、为何无指纹会话连词表都不给（O1 只许新建，给了只会诱导出被丢弃的写入）。
- `CHANGELOG` 在 PR#6 那条上补了「不升 `API_PROMPT_VERSION` 的代价」：存量 topic 名字不会被重新收敛，只能靠后续加工自然对齐。
- `README`：Cursor 行补三类解不出指纹的目录（workspace 文件路径、`.cursor/worktrees`、`empty-window`）；`omem process` 行补 `foreign_skipped` 的含义。

**验收**：三处文案与源码一致，`docs/README.md` 索引指向本文件。

## 4. 依赖顺序与里程碑

```
M1  S1（幂等化）
M2  S3（判据统一）＋ S5（字段统一，可并行）
M3  S2（刷新入口）← 必须等 S3
M4  S4（可见性）＋ S6（文档收口）
```

| 阶段 | 内容 | 完成判据 |
| --- | --- | --- |
| M1 | S1 | 空转零提交；重复 `verify` 幂等 |
| M2 | S3 + S5 | 「api_state ok 且无引用」计数 0；两侧 topic 字段一致 |
| M3 | S2 | `refreshViews` 唯一入口；doctor 两项集合检查为 0 |
| M4 | S4 + S6 | 汇总分列；三处文档对齐 |

S1 排第一：它有现成证据（`bd24934`），且不依赖任何其他议题。S2 必须等 S3——否则每次刷新都会把错误的「已吸收」口径写进视图。S5 与 S3 无依赖，可并行，但不作为任何里程碑的门槛。

## 5. 验收门槛（沿用 v0.5 的既有门禁）

- `npm test` 全绿（参考基线：2026-12-02 实测 95 文件 / 912 例通过；**以动手时的 `npm test` 为准**）；
- `npm run smoke` 全绿；
- `npm run eval:search` / `eval:capability` / `eval:quotes` 三套不退化；
- 预算三上限不超（payload / instructions / 工具描述）；
- `npm run release:check` 通过；
- 真实库只读验证：视图不再把「队列已判完成」的会话列为待办（S2 的 doctor 检查落地前用等价脚本核对）、`process --dry-run` 的 pending 与 PROCESS.md 头部计数相符。`omem verify` 只覆盖置信度账本，不能替代这两项。

## 6. 非目标（本阶段明确不做）

- 不新增第四份 topic 视图，也不给 `omem topic list` 加排序开关；
- 不把 PROCESS.md 改成"全量清单"——窗口 + 隐藏标记是预算决定的，不是缺陷；
- 不做自动遗忘、不自动删除会话行、不自动合并跨项目 topic；
- 不引入 daemon / watcher 来保证视图新鲜（保持按需刷新）；
- 不改 `RULE_*` 与 `save_memory` 契约（沿用 v0.5 红线）。

## 7. 开放问题的裁决（2026-12-02）

### 7.1 跨项目同主题 —— **不建合并通道（NO-GO，附重评条件）**

撞车要同时满足「两个项目真有同一主题」与「模型恰好选了同一个 slug」。目前真实库 0 次（`cross-project-topic-reused` 尚无记录）；而 `omem merge-topic` 至少得处理归档、证据链合并、`project` 迁移三件事，代价远大于收益。

**重评条件**：日志里出现 **≥3 组不同的 `(topic, from_project, to_project)`**。计数：

```bash
grep -o '"status":"cross-project-topic-reused"[^}]*}' ~/.omem/logs/omem.log | sort | uniq -c
```

在此之前，替代方案是 S4 已落地的三件事：硬跳过、单独计数（`foreign_skipped`）、提示走 `omem add --topic` 或先归档原文档。

### 7.2 `API_PROMPT_VERSION` —— **只在「旧文档会变成错的」时升**

- **升版**：输出契约或语义变了，按旧 prompt 写下的文档会被判成错误结论（例如词表从「可复用」改为「仅参考」这类会改变既有正文含义的变更）。
- **不升版**：只影响未来写入的质量与风格，旧文档仍然成立（PR#6 的词表收束属此类，已在 CHANGELOG 写明代价：存量 topic 名字不会重新收敛）。
- **代价**：升版 = 全量重排（`requeuedByPrompt`）。当前库约 1,200 条待加工会话，重跑成本用 `omem process --dry-run` 的 token 估算先行确认。
- **落点**：常量在 `process/queue.ts`；改动必须同步 CHANGELOG 里那句代价说明，不另开决策文档。

### 7.3 `PROCESS.md` 的版本控制 —— **应脱钩，但不自动执行**

现状被证实不是理论问题：`.gitignore` 声明了它，可历史提交过的副本仍被跟踪，于是**每轮 `omem process` 都带一条 PROCESS.md 的 diff 进历史**（实测 `78cbf17` 那笔里有 18 行）。忽略规则只管未跟踪文件，这一点无法靠改 `.gitignore` 修好。

裁决：**不在 omem 里自动 `git rm --cached`**——那是在改用户数据仓的索引，超出「写入一笔记忆」的授权范围，而且与「冲突只报告」的既有姿态不一致。落地方式改为可观测 + 一行修复：

- `omem doctor` 新增 `Derived` 检查（`trackedDerivedViews`，`sync/git.ts`），报出仍被跟踪的派生视图并给出确切命令；
- 用户执行 `git rm --cached PROCESS.md`（**只对用户数据仓**，不针对 omem 源码仓）后，该行转为 ok；
- `MEMORY-INDEX.md` 不在忽略列表内，继续入库。
