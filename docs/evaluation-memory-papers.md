# Evaluation note: paper-grounded memory / recall tests

**中文摘要见下方「中文说明」。** This document explains how omem’s offline evaluation suite relates to published work on agent long-term memory and retrieval. It does **not** claim certification, compliance, or published benchmark scores.

Verified on: 2026-12-26. Machine-readable map: [`tests/eval/paper-memory-map.json`](../tests/eval/paper-memory-map.json).

## What omem is (and is not)

omem is a **local Markdown + Git** personal memory layer: one living document per topic, linear substring search with idf-weighted ranking (BM25 with `b = 0`), confidence and stale multipliers, optional `as_of` history via git. It has **no** vector index, **no** embedding model, and **no** automatic semantic merge. Semantic judgment stays with the Agent (`AGENTS.md`).

## Sources (verified)

| ID | Title | Authors (short) | Year | Venue / identifier | URL |
| --- | --- | --- | --- | --- | --- |
| longmemeval | LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory | Wu, Wang, Yu, Zhang, Chang, Yu | 2024 | arXiv:2410.10813 (arXiv comment lists ICLR 2025; not re-verified beyond that comment) | https://arxiv.org/abs/2410.10813 — code https://github.com/xiaowu0162/LongMemEval |
| locomo | Evaluating Very Long-Term Conversational Memory of LLM Agents | Maharana, Lee, Tulyakov, Bansal, Barbieri, Fang | 2024 | arXiv:2402.17753 | https://arxiv.org/abs/2402.17753 — project https://snap-research.github.io/locomo/ |
| memorybank | MemoryBank: Enhancing Large Language Models with Long-Term Memory | Zhong, Guo, Gao, Ye, Wang | 2023 | arXiv:2305.10250 | https://arxiv.org/abs/2305.10250 |
| madial-bench | MADial-Bench: Towards Real-world Evaluation of Memory-Augmented Dialogue Generation | He, Zhu, Wang, Wang, Haffari, Zhang | 2024 | arXiv:2409.15240 (comment: Submitted to NAACL 2025) | https://arxiv.org/abs/2409.15240 |
| bm25-survey | The Probabilistic Relevance Framework: BM25 and Beyond | Robertson, Zaragoza | 2009 | Foundations and Trends in Information Retrieval; DOI 10.1561/1500000019 | https://www.nowpublishers.com/article/Details/INR-019 |

Metadata for arXiv entries was checked via the [arXiv Atom API](https://export.arxiv.org/api/query) (title, authors, published date). The BM25 survey was checked via Semantic Scholar’s graph API for DOI `10.1561/1500000019`.

## Mapping evaluation ideas → omem

| Paper idea | omem analogue | Status |
| --- | --- | --- |
| LongMemEval IE / LoCoMo single-hop | Substring recall of living docs | **Supported** (synthetic Recall@k) |
| LongMemEval multi-session / LoCoMo multi-hop | Multi-token OR fallback (`relaxed`) across topics | **Partial** — retrieval only, no synthesis |
| LongMemEval knowledge updates | Same-topic overwrite; latest body in default search | **Supported** |
| LongMemEval / LoCoMo temporal | `search --as-of` git snapshot | **Partial** — revision/time anchor, not NL time QA |
| LongMemEval / LoCoMo abstention | Zero hits + guidance copy | **Supported** |
| MemoryBank forgetting | `stale` × `stale_weight` (default 0.5); archive excluded | **Partial** — not Ebbinghaus decay |
| MADial / IR ranking metrics | idf × tf saturation × confidence | **Supported** locally; **not** their MAP/MRR/nDCG on their corpora |
| Dense RAG / embeddings | — | **Out of scope** |
| Event summarization / generative QA | Optional `omem process` (not run here) | **Out of scope** for this suite |
| Semantic contradiction merge | Overwrite or `.conflict.md` report-only | **Out of scope** |

Related existing suite: [`tests/eval/search-capability.json`](../tests/eval/search-capability.json) (current-value / historical / multi-hop / abstain) already exercises several of these product behaviors without paper citations.

## What is measured

1. **Behavioral cases** in `paper-memory-map.json`: store, single-hop recall, multi-hop retrieval, knowledge update, `as_of` temporal recall, abstention, stale ranking, confidence ranking.
2. **Local Recall@k** on a tiny labeled synthetic query set (`pass_threshold` = 1.0 for that set only).
3. **Gap inventory**: abilities marked `out_of_scope` / `partial` must stay documented; the tests fail if the map drops those honesty tags.

Scores are **not** comparable to numbers published in LongMemEval, LoCoMo, MemoryBank, or MADial-Bench.

## How to run

```bash
# Vitest (also part of npm test)
npx vitest run tests/unit/paper-memory-eval.test.ts

# Standalone harness (needs build)
npm run eval:paper-memory

# Full regression
npm test
npm run smoke
```

All runs use an isolated temporary `OMEM_HOME`, synthetic Markdown fixtures, and **no paid model APIs**.

## How to read results

- **Pass** means omem’s documented Markdown/Git retrieval contracts hold on the synthetic fixtures.
- **Fail** means a product invariant or map honesty check broke — investigate before claiming “memory quality.”
- A green suite does **not** mean omem matches commercial chat-memory systems or embedding RAG on long dialogues.

## Real benchmark subset (LongMemEval cleaned)

| Field | Value |
| --- | --- |
| Source | [xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) (`longmemeval_s_cleaned.json`) |
| Paper | [arXiv:2410.10813](https://arxiv.org/abs/2410.10813) (MIT) |
| Subset | Stratified sample in `tests/eval/longmemeval/` — see `subset_meta.json` for seed, per-type caps, and compaction |
| What we measure | **Session Recall@k**: after ingesting each haystack session as a living Markdown topic, does top-k search return any `answer_session_ids` topic? |
| What we do **not** measure | Official LongMemEval LLM-as-judge answer accuracy / F1. No paid model APIs. |
| How to run | `npm run eval:longmemeval` · also `tests/unit/longmemeval-retrieval.test.ts` |

LoCoMo was considered second; this PR uses LongMemEval cleaned first (public JSON, session-level gold ids). Synthetic paper-memory cases remain as a **supplement** (`npm run eval:paper-memory`).

## Findings from this suite (2026-12-26+)

| Kind | Finding |
| --- | --- |
| Product behavior (documented) | After a knowledge update, a **stale** sibling that shares tokens can still appear in default search; with default `stale_weight`, the updated active doc ranks first and cooled hits are labeled `cooled (older note, lower search weight)`. History remains via `--all` / `--as-of` / `review` — not removed from the product surface. |
| Product fix | Multi-token OR fallback drops English function words (`use`, `the`, …). Abstention case `never use ORM` must stay empty when only weakly related “use …” docs exist. Chinese OR fallback unchanged. |
| Out of scope | Embedding RAG, Ebbinghaus forgetting, generative LoCoMo-style QA F1, official LongMemEval leaderboard numbers, paid/local model organization probes in this suite. |

## Improvement directions (not a feature roadmap)

| Kind | Direction |
| --- | --- |
| Defect | If a supported case fails, fix the retrieval/lifecycle bug — do not widen product scope. |
| Evaluation gap | Keep expanding synthetic KU / temporal / abstention fixtures; model-organization probes only if they stay unpaid and offline without new product features. |
| Stay out of scope | Vector DB, automatic forgetting curves, semantic contradiction merge, claiming official benchmark leaderboard numbers. |

---

## 中文说明

### 目的

用**可核验**的长期记忆 / 检索文献里的**评测想法**，对照 omem **今天真实具备**的能力（Markdown 活文档 + Git + 子串/idf 检索），补一套离线、零付费 API 的自动化测试与说明。目的是让评测更可引用、更诚实，而不是把 omem 包装成向量记忆系统或官方榜单选手。

### 测了什么

- **真实集（主）**：LongMemEval cleaned 的分层子集 → omem **会话级 Recall@k**（把 haystack session 写入隔离 `OMEM_HOME`，用基准问题检索，对照 `answer_session_ids`）。**不是**官方 LLM judge 成绩。
- **合成集（补充）**：写入与读回、单跳、多跳检索、知识更新、`as_of`、弃权、`stale` 降权、置信度排序与本地 Recall@k。
- 映射表里必须保留 `partial` / `out_of_scope`，防止“假装跑了论文基准”。

### 怎么跑

```bash
npx vitest run tests/unit/longmemeval-retrieval.test.ts
npm run eval:longmemeval
npx vitest run tests/unit/paper-memory-eval.test.ts
npm run eval:paper-memory
npm test && npm run smoke
```

### 结果怎么读

通过 = 产品契约在合成夹具上成立。  
通过 ≠ 通过 LongMemEval / LoCoMo / MADial 官方评测，≠ 具备 embedding RAG。

产品契约（本轮已钉住）：① 知识更新后，共享词的 `stale` 兄弟仍可出现在默认检索，但带 `cooled (older note, …)` 标注，active 更新文档排第一；历史入口不变。② OR 回退忽略英文虚词，`never use ORM` 一类弃权不再经 `use` 泄漏。

细节与英文出处表见上文；机器可读映射见 `tests/eval/paper-memory-map.json`。

**未做**：本地/mock 模型的「组织质量」探测——会引入新的评测面与依赖，超出本轮行为修复范围。
