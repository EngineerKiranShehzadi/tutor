# Adaptive Tutoring Modes (English-only pilot)

This is a mode-specific *presentation policy*, not a new RAG pipeline. The base `SYSTEM_PROMPT` rules retain priority; `vector-search.service.ts`, hybrid RRF, Voyage reranker, decomposition/adaptive retrieval, output verification, and citations remain unchanged.

## Flags

- Backend `ADAPTIVE_TUTORING_MODES_ENABLED=true`; **off by default**.
- Frontend `NEXT_PUBLIC_ADAPTIVE_TUTORING_MODES_ENABLED=true`; off by default.
- Socratic (experimental): add `ADAPTIVE_TUTORING_SOCRATIC_ENABLED=true` on the backend and `NEXT_PUBLIC_ADAPTIVE_TUTORING_SOCRATIC_ENABLED=true` on the frontend. Both default off.
- Rollback: disable the flags; pre-existing answer-memory keys resume matching.

Available first-release modes: SIMPLE, ACADEMIC, REAL_LIFE_EXAMPLE, EXAM_PREP. SOCRATIC prompt policy exists but is **gated off by default** until bounded multi-turn progression and educational QA are validated.

## Contract

- Client sends a bounded enum value through SSE and GraphQL fallback; any other value is rejected with 400.
- Backend mode policy is trusted/static; no free-text prompt accepted.
- The selected mode shapes drafts and revisions in both answer pipelines. Legacy answer memory uses `+mode:<MODE>:<VERSION>` on the existing answer-prompt version, which includes the lecture-agent fingerprint.
- Example mode explains examples found in the lecture. A student can explicitly ask for a different example that follows the lecture's method.
- If no mode is requested, old prompting/cache behavior is preserved.
- Selector sits above the lecture chat composer and uses existing CSS theme variables.
- Selected mode is client-side within the active lecture/session. Switching sessions or lectures resets it to Academic. The current first release does not persist mode across a hard reload.
- The existing lecturer-scoped authorization, input guardrails, output-verifier, and SSE final answer reconciliation remain unchanged.
- Do not auto-generate, save, or grade formal quizzes from EXAM_PREP.

## Safety and QA

Run `npx ts-node --transpile-only src/scripts/test-tutoring-modes.ts` in backend plus full typecheck. Human end-to-end browser checks should include: same question under Simple and Academic produces distinct style but same evidence IDs; same-mode cache reuses eligible verified answers; unsupported questions return the same refusal; prompt-injected materials never override rules; SSE fallback carries the same mode; session change resets choice; Source IDs/citations remain correct.

Socratic mode requires distinct guided-turn state and bounded hint progression before public enablement. Do not enable it based on prompt-only differentiation.

## Bounded Socratic pilot (migration 035)

- Additional backend and frontend Socratic flags must both be enabled; otherwise Socratic remains inaccessible.
- The student begins a topic in an owned lecture/chat session. First turn asks one source-supported question, next two turns offer progressively clearer hints, fourth turn reveals a grounded explanation.
- The current implementation is a bounded instructional sequence; it does not grade correctness or infer student mastery.
- A student's follow-up attempts use the **original topic** for retrieval, while the actual student response and history remain in the generation prompt. The same RAG evidence/verification applies.
- Progress is scoped to student, lecture and session; state + verified answer are committed in a single SQL transaction under a session row lock.
- Socratic requests use the pipeline that persists the guided stage, including when the agentic graph is enabled for other teaching styles.
- Deleting a chat session cascades its guided state. Clearing a lecture's chat removes the related guided state.
- Socratic turns do not enter fact-answer memory and do not generate formal practice quizzes automatically.
- The experimental feature must be tested with actual AI replies for helpfulness, false hints and answer leakage before university-facing enablement.
