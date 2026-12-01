# Admin RAG evaluation

**RAG Evaluation** lists approved Golden Cases by lecture and dataset version, with counts for answerable and unsupported questions. **View cases** displays the approved questions and their evidence IDs. **Run evaluation** takes a snapshot of all approved cases for that version and scores the set in one run.

Live retrieval runs use an active or retained previous version with complete embeddings and 1–2,000 approved cases. The run saves Recall@5/15, MRR, nDCG@5, applicable retrieval refusal rates, and latency in benchmark history. Unsupported refusal is measured when the approved set includes unsupported questions. Answer and citation assessments require recorded predictions with the relevant evidence.

**Golden Cases** shows the cases saved for the selected dataset version. Publication automatically drafts cases from authored Q&A, and admins can review and edit those cases. For offline evaluation, run `npm run export:gold -- <datasetVersionId> <out-gold.json>` from `backend` to export approved cases. **Import a recorded benchmark** accepts paired golden and prediction JSON files following `backend/evaluation/README.md`. Recorded imports require 10–2,000 reviewed cases, including answerable and unsupported questions. Both paths use the same Golden RAG evaluator.

`037_rag_benchmark_runs.sql` persists only aggregates, counts, dataset scopes and SHA-256 fingerprints. It does **not** persist the raw golden questions, prediction text, student names, or trace contents. The upload is admin-only and not available to students.

**Safety:** Do not upload personally identifiable information, production conversations, or confidential lecture material into benchmark inputs. No live production migration has been run. Migration 037 depends on prior migrations. Only deploy after isolated and staging verification.
