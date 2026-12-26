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

## Findings from this suite (2026-12-26)

| Kind | Finding |
| --- | --- |
| Product behavior (documented) | After a knowledge update, a **stale** sibling that shares tokens can still appear in results; with default `stale_weight`, the updated active doc ranks first. Tests assert first hit + body, not exclusive topic sets. |
| Evaluation / UX gap | Multi-token queries that fail strict AND fall back to **OR**. Shared English tokens such as `use` can leak weakly related docs. Prefer distinctive query nouns in abstention fixtures; product may later strip more English particles (keep scope small). |
| Out of scope | Embedding RAG, Ebbinghaus forgetting, generative LoCoMo-style QA F1, official LongMemEval leaderboard numbers. |

## Improvement directions (not a feature roadmap)

| Kind | Direction |
| --- | --- |
| Defect | If a supported case fails, fix the retrieval/lifecycle bug — do not widen product scope. |
| Evaluation gap | Richer synthetic sets; optional local-model distillation probes (still unpaid / mockable); English particle handling for OR fallback. |
| Stay out of scope | Vector DB, automatic forgetting curves, semantic contradiction merge, claiming official benchmark leaderboard numbers. |

---

## 中文说明

### 目的

用**可核验**的长期记忆 / 检索文献里的**评测想法**，对照 omem **今天真实具备**的能力（Markdown 活文档 + Git + 子串/idf 检索），补一套离线、零付费 API 的自动化测试与说明。目的是让评测更可引用、更诚实，而不是把 omem 包装成向量记忆系统或官方榜单选手。

### 测了什么

- 写入与读回、单跳召回、多跳**检索**（非语义综合）、同 topic 更新后的当前值、`as_of` 历史快照、零命中弃权、`stale` 降权与归档排除、置信度排序。
- 本地合成语料上的 Recall@k（仅对该语料有意义）。
- 映射表里必须保留 `partial` / `out_of_scope`，防止“假装跑了论文基准”。

### 怎么跑

```bash
npx vitest run tests/unit/paper-memory-eval.test.ts
npm run eval:paper-memory
npm test && npm run smoke
```

### 结果怎么读

通过 = 产品契约在合成夹具上成立。  
通过 ≠ 通过 LongMemEval / LoCoMo / MADial 官方评测，≠ 具备 embedding RAG。

本套件还记录了两处**诚实发现**：① 知识更新后，共享词的 `stale` 兄弟仍可能出现在结果里，默认降权下更新后的 active 排第一；② 多词查询 AND 失败后的 OR 回退，会因英文虚词（如 `use`）误召回——弃权夹具需用更独特的词。

细节与英文出处表见上文；机器可读映射见 `tests/eval/paper-memory-map.json`。
