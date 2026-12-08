# Lecture RAG evaluation

## Historical baseline

The archived prediction capture contains 317 factual, answerable cases for lecture 2, dataset version 8. Re-running the existing scorer before editing the pipeline produced these results.

| Metric | Baseline |
| --- | ---: |
| Vector recall@5 | 94.01% |
| Hybrid recall@5 | 99.68% |
| Final-context recall@5 | 100.00% |
| Final-context MRR | 0.9932 |
| Retrieval latency p50 | 1,852 ms |
| Retrieval latency p95 | 2,333.2 ms |
| Answer faithfulness | Unmeasured, zero reviewed answers |
| Correct refusal | Unmeasured, zero unanswerable cases |
| Injection block rate | Unmeasured |
| Calls per question | Unmeasured |

## Current benchmark

The repository includes a 120-case English fixture based on 12 authored handbook entries. It covers factual questions, explanations, follow-ups, multipart questions, clarification, unsupported questions, unrelated questions, and injection attempts. The runner creates a disposable lecture, pins the published dataset for the run, and removes its fixtures when finished. It records final-evidence recall and MRR, separately judged faithfulness with its denominator, refusal and injection block rates, clarification rate, latency percentiles, and traced LLM calls.

The benchmark stopped at provider validation because `OPENAI_API_KEY` was unset. After-refactor quality numbers, measured ablation comparisons, and proof of non-regression remain pending.

Run from `backend` with a disposable PostgreSQL URL and configured English embedding, reranker, and LLM providers.

```bash
npm run eval:lecture-graph -- /tmp/lecture-graph-control.json
RAG_RETRY_HYDE=true npm run eval:lecture-graph -- /tmp/lecture-graph-hyde.json
RAG_RETRY_PARAPHRASES=true npm run eval:lecture-graph -- /tmp/lecture-graph-paraphrases.json
DATASET_QA_EMBED_QUESTION_ONLY=true npm run eval:lecture-graph -- /tmp/lecture-graph-question-only.json
DOCUMENT_EMBEDDING_CONTEXT_HEADER=false npm run eval:lecture-graph -- /tmp/lecture-graph-no-header.json
```

Hold the case set and model versions fixed across runs. The defaults preserve question-plus-answer embeddings, enable the requested context header, and leave optional retry expansions disabled while quality measurement is pending.
