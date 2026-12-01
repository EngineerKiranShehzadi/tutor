# Admin RAG evaluation

In **Golden Cases**, select a lecture and one of its dataset versions, then click **Generate gold.json**. The file contains the approved cases for that version and can be downloaded. **Open RAG Evaluation** carries the file fingerprint and dataset scope into the evaluation screen. If the approved cases change before the run, generate a fresh file.

**Run evaluation** measures retrieval against the selected dataset version and saves the results in benchmark history. Use an active or retained previous version with complete embeddings and 10–2,000 approved cases, including both answerable and unsupported questions. The run reports Recall@5/15, MRR, nDCG@5, retrieval refusal rates, and latency. Answer and citation assessments require recorded predictions with the relevant evidence.

**Import a recorded benchmark** accepts paired golden and prediction JSON files following `backend/evaluation/README.md`. Both paths use the same Golden RAG evaluator.

`037_rag_benchmark_runs.sql` persists only aggregates, counts, dataset scopes and SHA-256 fingerprints. It does **not** persist the raw golden questions, prediction text, student names, or trace contents. The upload is admin-only and not available to students.

**Safety:** Do not upload personally identifiable information, production conversations, or confidential lecture material into benchmark inputs. No live production migration has been run. Migration 037 depends on prior migrations. Only deploy after isolated and staging verification.
