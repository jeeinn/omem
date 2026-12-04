# omem 检索排序改造（P0）：裁决与实施计划

> 目标版本：`0.8.0`（发版需另行确认，本文不构成发版依据）
> 分支：`feat/search-idf-ranking`
> 状态：**已实施**（C1/C2/C3 完成，未提交、未发版）
> 定性：**不是新增能力，是兑现已写进 README 与 MCP 文案的两个承诺**

## 1. 背景

现行排序（`src/core/search.ts:98`）：

```ts
score = hits * 1000 + row.confidence * weight * 100
```

`hits` 是「命中了几个不同的查询词」，`weight` 是 stale 时的 `0.5`。三个可测的后果：

| # | 现象 | 证据 |
| --- | --- | --- |
| D1 | **词频完全不参与排序**。同一查询词出现 1 次与出现 40 次的文档，在 `hits` 相同时分数完全相同 | `search.ts:84-92` 只做 `includes` 布尔判定，`hits++` 不累计次数 |
| D2 | **confidence 在 `hits` 不同时影响为 0%**。`hits*1000` 的量级使 `confidence`（上限 0.9 → 90 分）只能做同分 tie-break | `search.ts:98` |
| D3 | **`stale ×0.5` 实际只有 3.8%**。`(1000+40) vs (1000+80)` → 0.963，而 README 承诺的是 `×0.5` | `README.md:12`、`ARCHITECTURE.md:135` |

D2 与 D3 是**对外声明过的行为未兑现**，这是本次改动的正当性来源；D1 是结构性缺失。三者都不是「BM25 更先进」这类偏好问题。

真实语料抽样（337 篇，成员实测）：`q="边界观"` 旧实现把只提及一次的 `rule-13` / `dream-night` 排进前五，新实现给出整个 `boundary-view` 系列；`q="部署"` 旧实现把一次提及的 `boundary-view-30` 排第一。

## 2. 裁决记录

评估由全栈研发师（技术方案）与质量测试官（影响面）分头给出，团长复核后裁决如下。

### 2.1 采纳

| 项 | 裁决 | 依据 |
| --- | --- | --- |
| 方案 | **A：IDF + 字段权重 + tf 饱和，`b = 0`** | 否决长度归一：语料 `avgLen=313`、`max=1492`，`b=0.75` 时最短文档被奖励到 0.35、最长被罚到 3.83，11 倍摆动，且方向与 D1 要修的症状**相反** |
| `k1` | **1.6** | 成员对 5 条判据 × 4 组参数做了扫描，`k1=1.2`（文献默认）在 D1 用例上不通过；`1.6` 是可行区间下沿，且对堆词文档的边际仍 > 1 |
| `wTitle` | **2，不做 title/body 扣减** | `title = deriveTitle(body)`（`entry.ts:313`，取正文首行），`lower` 是整篇正文 → `title ⊂ body`。`2 + 1 = 3` 与「`wTitle=3` 且扣减」**数学恒等**，扣减多 3 行代码换零收益。**代码里必须注释净效果是 3×**，否则后人会「修正」成 3 导致权重翻倍 |
| `wTags` / `wBody` | **2 / 1** | tags 不在 body 里（`index.ts:82` 空格拼接），无重复计数 |
| `confFloor` | **0.5** | 乘子域 `(0.5 + conf·weight)` ∈ [0.5, 1.5]；0.35→0.85、0.9→1.4，1.65× 区分度（现行为 0%） |
| `stale` 幅度 | **接受 3.8% → 44%** | 作用点不变（仍乘在 confidence 上），幅度回到 README 承诺的 ×0.5 附近。这是修 bug 不是改语义 |
| 排序末位键 | **补 `topic`** | `store.ts:57` 的 `walkMd` 没有 `.sort()`，末位并列时顺序取决于 readdir，跨机器不一致。顺手修既有缺陷 |
| 消融期望 `search-capability.json:126` | **不可变契约** | 若实施后红，回退参数而不是改期望值 |
| `rank` 字段 | **保留 `-hits`** | 换成 `-score` 会让 MCP schema 变成不可解释的小数，且 `mcp-tools.test.ts` 的 `undeclared()` 会红。只改文案 |

### 2.2 否决

| 否决项 | 理由 |
| --- | --- |
| `config.toml` 加 `search.ranking` 开关 | ① `search.ts:56-58` 明文禁止「第二套排序口径」，开关一加就是 `current/as_of × legacy/new` 四条路径；② 要穿透 `SearchQuery` + 4 处 config + 序列化往返测试；③ **逃生阀用版本回退就够**：`npm i -g @jeeinn/omem@0.7.0`，10 秒级、零持久状态，`omem_status` 能确认跑的是哪个 build |
| `b` 参与长度归一 | 见 2.1，方向与症状相反 |
| 9 格 OS/Node 矩阵 + 4 客户端真机 | 裁剪为 3 格（Windows 本机 + CI Linux，Node 22.5 / 24）+ 2 客户端（Claude Code / WorkBuddy）。浮点跨平台差异用「分数量化到 1e-6 再比较」消除，不靠矩阵穷举 |
| 23 条用例 / 40 篇语料 / 双人标注 | 裁剪为 14 条用例 + 20 篇语料 / 12 query / 单人标注。保留全部硬门禁 |
| 「那一对真实文档必须翻转」作为验收标准 | 该对边际仅 1.04–1.14，本质近似平手，做 CI 会 flaky。**性质用例一律用构造语料**，真实语料只做 PR 内人工抽查 |

### 2.3 口径更正

`tests/unit/` 是 **97 个 `*.test.ts` + 1 个 `helpers.ts`**，共 **926 条 `it()`**。此前口径中的「98 个测试」是文件数误用。门禁写 `926/926 + 退出码 0`。

## 3. 目标与非目标

**目标**

1. 词频进入打分，且饱和（不线性膨胀）。
2. 查询词稀有度（IDF）进入打分。
3. `confidence` 从加数改为乘子，使其在 `hits` 不同时仍有作用。
4. 排序成为**全序**，跨机器确定。
5. 上述全部在零新增依赖、零持久索引、零启动开销下完成。

**非目标**

- 不做长度归一（`b = 0`，无 `avgLen`）。
- 不引入时间衰减（`README.md:12` 明确拒绝；`last_confirmed` 仅作同分排序）。
- 不改命中集合（`matched` 必须逐条不变）。
- 不改会话检索路径（`searchSessionsPage` 仍是 `tokenHits → occurrences`）。
- 不建倒排表、不做分词、不加向量。

## 4. 公式与参数

```ts
const RANK = { k1: 1.6, wTitle: 2, wTags: 2, wBody: 1, confFloor: 0.5 } as const;

// Lucene 形式：+1 保证 idf 恒 > 0。禁用 raw 形式 ln((N-df+0.5)/(df+0.5))——df > N/2 时转负。
const idf = (n: number, df: number) => Math.log(1 + (n - df + 0.5) / (df + 0.5));

// tf 饱和：b = 0 时 BM25 的退形式。tf=1 → 1.0（正文出现一次 = 1 分），上界 k1+1 = 2.6。
const tfWeight = (tf: number) => (tf * (RANK.k1 + 1)) / (tf + RANK.k1);

score = Σ_t idf(N, df_t) · tfWeight(tf_t) · (confFloor + confidence · staleWeight)
```

`tf_t = 2·count(title) + 2·count(tags) + 1·count(body)`。`title ⊂ body`，所以标题命中净效果 3×（2 + 1）。

**由此产生的一条显式设计决定**（写进代码注释）：`tf` 的上界 2.6× 大于 confidence 的乘子域 1.65×，因此**词频可以压过 confidence**（40 次提及 vs 1 次提及，即便后者置信度高 0.25）。这是有意的：相关度是一阶信号，置信度是乘子。堆词护栏由饱和上界提供——200 次重复的 tf 权重 2.58，只比 3 次的 1.70 高 1.52×，配合低置信度无法反超。

`N` 与 `df` 的定义域是**过滤后、成员判定前**的语料（status / topic / domain / project 过滤之后），与 BM25 的 collection 语义一致。

## 5. 接入点

| 位置 | 改动 |
| --- | --- |
| `src/core/search.ts:1-4` | 文件头注释：删「不用 bm25」，改为 idf 加权子串匹配 |
| `src/core/search.ts:54-63` | `rank()` 文档注释：写明打分式、`b=0` 的理由、`title ⊂ body` 的净 3× |
| `src/core/search.ts:64-106` | `rank()` 主体：两遍遍历（过滤+tf+df → 判定+打分），排序四键 |
| `src/core/search.ts:183` 附近 | 复用已有 `countOccurrences`，不新增函数 |
| `src/core/search.ts:146` | 不改（`rank: -r.hits`） |
| `src/mcp/tools.ts:175` | schema description：`idf-weighted substring ranking (bm25-family, b=0)` |
| `src/mcp/tools.ts:761` / `774` | detail 行与 footer 同步 |
| `ARCHITECTURE.md:135` | 「没有 bm25」整句重写 |
| `README.md:12` | 去掉 `search.ts:84,99` 行号引用（必然漂移） |
| `tests/unit/search-evidence.test.ts:70` | 断言改写而非删除：`toContain('idf')` |

**不动的文件**：`src/core/index.ts`（`df` 不预建）、`src/core/history.ts`、`src/core/query-tokens.ts`、`src/commands/*`。

`df` 逐查询现算的理由：中文字符串没有分词（`query-tokens.ts` 只做停用词剥离），查询词是**任意子串**，词表无界——预建 df 等于建 n-gram 倒排表，正是 `ARCHITECTURE.md:135` 禁止的形态。附带好处：`as_of` 历史视图用**历史语料**算 idf，不与当前索引混算。

## 6. 不变量核对

| # | 不变量 | 结论 |
| --- | --- | --- |
| 1 | 零运行时依赖 | 无冲突。只用 `Math.log` + 同文件已有 `countOccurrences` |
| 2 | 无索引数据库 / 不新增持久化文件 | 无冲突。`df` 是 `rank()` 局部变量，查询结束即丢 |
| 3 | 确定性 | 强化。四键全序（score → hits → last_confirmed → topic），分数先量化到 1e-6 再比较 |
| 4 | `stale ×0.5` | 作用点不变，幅度 3.8% → 44%（已签字） |
| 5 | 过滤语义 | 逐字不变（`search.ts:73-80` 原样保留） |
| 6 | OR 回退 | 等价（`all` 标志改为 `hits !== T`） |
| 7 | 纯 topic 查询按 created 倒序 | 不变（`tokens=[]` → 全 0 分 → 后续 created 重排） |
| 8 | `matched M · showing N` | 不变（成员判定等价，`matched = ranked.length`） |
| 9 | `as_of` 只读历史视图 | 不变，且 idf 语料自动跟随快照 |
| 10 | 会话检索 | 不碰（`searchSessionsPage` 独立路径） |
| 11 | MCP 文案契约 | **同批改动**（C3），否则描述与实现不符 |

## 7. 实施步骤与验收

### C1 `test(search): pin ranking cases that fail today`（先红）

新增 `tests/unit/search-ranking.test.ts`，13 条公共 API 用例：

| 编号 | 断言 | 改造前 |
| --- | --- | --- |
| R1 | 同 hits 时词频高的文档排在词频低的之前（6 篇语料，深文档置信度更低） | **红** |
| R2 | 同 hits 下稀有词命中排在高频词命中之前（8 篇常见词 vs 1 篇稀有词） | **红** |
| R3 | 同词频时置信度高的在前（守 `index.test.ts:51` 既有语义） | 绿（防回归锚点） |
| R4 | stale 的降权是 31% 乘子，不足以抹平 14 倍词频差 | **红** |
| R5 | `staleWeight=1` 时高置信度 stale 仍排第一（消融反向锚点） | 绿 |
| R6 | 三键全并列（钉住 `last_confirmed`）时按 topic 升序 | **红** |
| R7 | 同一 query 连跑三次顺序一致 | 绿 |
| R8 | 单文档库：分数有限、无 NaN | 绿 |
| R9 | 全库无该词：`matched=0`，不抛错 | 绿 |
| R10 | 空 query 且无 topic 返回空 | 绿 |
| R11 | 纯 topic 查询返回活文档，不受打分过滤 | 绿 |
| R12 | `matched` 不受 limit 影响 | 绿 |
| R13 | 中文整句的 token 与命中数不变 | 绿 |

实测：改造前 **4 红 / 9 绿**，红点即 R1/R2/R4/R6——三个缺陷（词频缺失、IDF 缺失、降权幅度、非全序）都被钉住，没有一条是「凭感觉」的。

### C2 `feat(search): idf + field weights + tf saturation`

改 `src/core/search.ts`，并导出 `idf()` / `tfWeight()` 两个纯函数（可复算性要求），追加 2 条白盒用例：

| 编号 | 断言 |
| --- | --- |
| R14 | `idf` 对 df 单调递减，且 `df=N` 时仍 > 0（钉住 Lucene 形式，raw 形式会转负） |
| R15 | `tfWeight(1) === 1`；`tfWeight(40)/tfWeight(3) < 1.6`；`tfWeight(400)/tfWeight(40) < 1.05` |

### C3 `docs(contract): ranking wording`

`src/mcp/tools.ts`（schema description + footer）、`ARCHITECTURE.md:135`、`AGENTS.md`（「instead of an opaque bm25 score」）、`docs/手动测试指南.md:154`、`README.md:12`（去行号）、`src/core/index.ts`（`rank` 字段注释）、`tests/unit/search-evidence.test.ts`（断言改写为 `idf-weighted`）、`CHANGELOG.md` 的 `[Unreleased]`、`docs/README.md` 索引。

## 7.1 实施结果（2026-12-04）

| 验收项 | 结果 |
| --- | --- |
| `npx vitest run` | **941 通过 / 98 文件 / 退出码 0**（926 既有 + 15 新增，既有用例零改动） |
| `tsc --noEmit` | 通过 |
| `npm run eval:search` | 8/8 |
| `npm run eval:capability` | 12/12 + 消融 3/3 |
| 确定性 | R7 连跑三次同序；分数量化到 1e-6 |
| 真实语料抽查（只读） | `边界观` 前两名均为 `boundary-view-*` 正篇（旧实现混入只提及一次的文档）；`部署` 首位为 `node-nvm-corepack-deploy`（旧实现首位是只提过一次的 `boundary-view-30`） |
| 性能 | 单次 `omem search` 端到端 ~0.82 s，其中绝大部分是 Node 启动与索引重建；排序本身仍在 1–2 ms 量级 |

**未做**：`npm run build` 产出的 `dist/` 是构建产物，不提交；未执行任何 commit / tag / push。

## 8. 风险与回滚

| 风险 | 触发 | 处置 |
| --- | --- | --- |
| 参数边际薄导致排序抖动 | 真实语料上个别文档对近似平手 | 性质用例只用构造语料；真实语料人工抽查进 PR 描述，不进 CI |
| 字段权重重新偏爱短文档 | `title` 就是首行，短文档标题天然含查询词 | `wTitle=2`（净 3×）而非 3；堆词护栏用例反向约束 |
| 性能随语料线性下降 | > 3000 篇 | 触发点写入本文：文档数 > 3000 或 p95 > 20 ms 时再加惰性 df 缓存（keyed by token + 索引变更计数），P0 不做 |
| 需要回滚 | 线上出现「该命中的 0 结果」 | `npm i -g @jeeinn/omem@0.7.0`（版本回退，非配置开关）；同时把触发用例补进 `tests/eval/` |

## 9. 遗留

- `environment` 维度（吸收 shrimp-memory 的「结论适用环境」）不在本次范围，需先改 `AGENTS.md` 定义边界。
- `omem topics merge`（当前只有 `topics rename`，目标存在即拒）不在本次范围。
- `## History` 演进史段不在本次范围——它与「内容不变不重写」的确定性要求有冲突，需要单独设计。
