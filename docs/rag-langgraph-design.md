# Lecture RAG graph design

## Baseline

- Branch point `e7c72fd` on `test/unit-suite-refresh`. New branch `refactor/lecture-rag-langgraph`.
- Backend and frontend TypeScript checks passed. The backend has no lint script. Frontend lint prompts for an ESLint configuration and cannot run in CI as configured.
- The frontend Node runner passed all three test files. The backend Node runner passed five of six. `video-chat-integration.test.cjs` exited with status 1.
- Python ran 26 tests. The PowerPoint locator test failed when LibreOffice exited with status 1. The other 25 passed.
- The default `npm test` target was blocked by the local-DB guard. The schema initialized successfully on a disposable pgvector database. The runner stopped at `observability` after three suites passed. Nine of 23 observability assertions failed, including legacy span names, cache reuse, and retrieval counters. The local configuration had enabled the optional graph and the answer LLM lacked credentials.
- Rescoring the existing archived predictions yielded final-context recall@5 of 1.000 and MRR of 0.9932 on 317 factual questions pinned to lecture 2, version 8. Retrieval capture p50 was 1,852 ms and p95 was 2,333.2 ms. The capture has zero unanswerable cases and zero reviewed grounding verdicts. A comparable end-to-end baseline needs the same pinned corpus, a varied gold set, and working model providers.

## Current execution path

| Area | Entry points and responsibilities |
| --- | --- |
| API | `backend/src/routes/chat.routes.ts` handles REST SSE. `backend/src/graphql/resolvers/chat.resolver.ts` handles `askLectureAgent`. Both apply quota and call `services/chat/chat.service.ts`. The service manages ownership, profile readiness, version selection, history, tracing and turn writes. |
| Analysis | `services/chat/query-router.service.ts` routes greetings, summary requests and questions. `services/retrieval/query-rewriter.service.ts` resolves contextual references. `rag/query-processing/decomposition` detects and decomposes multipart requests. `services/tutoring/concept-application.service.ts` handles requests for examples. |
| Retrieval | `services/retrieval/vector-search.service.ts` and `fulltext-search.service.ts` search lecture/version membership. The former fuses rankings with RRF. `context-family.service.ts` adds related chunks and `rerank.service.ts` applies the relevance floor and context budget. `rag/query-processing/retrieval/decomposed-retrieval.service.ts` handles multipart coverage. `rag/query-processing/adaptive-retrieval` plans targeted searches. |
| Answer memory | `services/retrieval/rag-answer-memory.service.ts` normalizes exact keys, optionally does semantic lookup, checks version membership, and stores answers. The direct chat path can reuse its query embedding on a cache miss. |
| Graph | `rag/agentic-graph/entry.ts` is the conditional adapter. `state.ts` defines channels, `graph.ts` defines edges, and `nodes.ts` handles decisions. `deps.ts` defines injectable dependencies. `production-deps.ts` binds real retrieval, generation and verification services. Summary, multipart, Socratic and some example requests use the direct path. |
| Finalization | `services/chat/answer-generation.service.ts` builds the grounded prompt. `rag/guardrails/output/output-guardrail.service.ts` applies verifier, format repair and PII policy on the direct path. `services/tutoring/socratic-state.service.ts` owns stage progression and transaction support. `services/courses/lecture-summary.service.ts` builds publish-time summaries and reads stored summaries. |

Paths in the table are relative to `backend/src` unless fully qualified.

## Target graph

`preflight → input_guardrail → query_analysis → route`.

- `preflight` validates ownership and readiness, pins the dataset version, and loads bounded history and tutoring configuration. Both APIs invoke this graph through one entry. Authentication and quota remain at the transport boundary.
- `input_guardrail` applies deterministic length, pattern and PII checks, followed by an English and safety classifier. Safe masked text is the input to every later node. Rejections have generic responses and preserve HTTP 400 semantics for unsafe requests.
- `query_analysis` recognizes deterministic greetings and whole-lecture summaries, then uses one structured model call for category, reference resolution, clarification and decomposition. On failure it records a fallback and continues as a factual query.
- `route` selects fixed greeting or out-of-scope replies, a stored pinned summary, a clarification, or retrieval. Clarification pauses with `interrupt` and resumes with one follow-up on the same session checkpoint. Validate and mask the reply before supplying it to the checkpoint. Serialize requests for the same session and keep request-local objects outside checkpoint state. [LangGraph interrupt and resume documentation](https://docs.langchain.com/oss/javascript/langgraph/thinking-in-langgraph)
- The retrieval branch checks eligible exact memory, searches the pinned snapshot, applies the existing English reranker and relevance floor, then grades evidence. `Send` dispatches multipart searches in parallel. A reducer accumulates indexed results for merge, preserving per-part coverage. A second attempt uses a distinct query and receives the attempted queries and feedback. Empty floor-passing evidence returns a fixed refusal.
- `generate` gets the evidence, sanitized question, lecture title, tutoring instructions and stage. History resolves references. The chunk text is the grounding evidence. The summary branch uses only the summary stored on the pinned version.
- `output_guardrail` uses the generation evidence, allows up to two revisions, checks format repairs against the grounded draft, and scans for PII. Fixed replies also pass through finalization. A verifier outage after retry returns an availability error before persistence.
- `persist` saves the final answer and sources, records trace metadata, and writes eligible verified answers to memory after a successful turn save. Socratic progression and turn save share one transaction. SSE reports stage progress and sends the finalized response.

## State

| Scope | Fields |
| --- | --- |
| Request | `maskedQuestion`, bounded `history`, `lectureId`, `studentId`, `sessionId`, `pinnedDatasetVersionId`, `traceId`, profile and teaching mode. Raw input is request-local. |
| Decision | `guardrailResult`, `category` (`greeting`, `fact`, `explanation`, `summary`, `followup`, `out_of_scope`, `unsafe`), `needsClarification`, `clarifyingQuestion`, `clarificationRound`, `standaloneQuery`, `subQueries`. |
| Evidence | `retrievalAttempt`, `triedQueries`, `graderFeedback`, `documents`, `isRelevant`, indexed sub-results with an append reducer, coverage and missing parts. |
| Answer | `draft`, `verification` (`VERIFIED`, `REVISE`, `INSUFFICIENT_EVIDENCE`), `revisionCount`, `socraticStage`, final `answer`, `sources`, status, cache eligibility and verification outcome. |

## Questions about a paused video

The student player reads its paused position at send time. Streaming and GraphQL share the same optional video ID and millisecond offset. The request trace records the received position and the routing decision separately in `playbackPositionMs` and `playbackQuestion`. The router tolerates small spelling and spacing errors in references to the current moment without changing the stored question.

After session and input checks, the graph selects a bounded passage of the matching lecture transcript. When a spoken example number and title identify one written task in the pinned dataset version, the passage also includes that title and task to clarify transcription errors. Generation and verification receive the same evidence. These turns skip shared answer memory and lecture-wide search because the same question can have a different answer after seeking. Saved transcript cues have their own IDs and never appear as dataset chunk IDs.

## Historical video removal inventory

Reference search included `PlaybackPosition`, `PlaybackTopicContext`, `getPlaybackTopicContext`, `isPlaybackExampleRequest`, `LectureVideoPlayer`, `positionMs`, `youtubeUrl`, `youtubeVideoId`, `youtube_url`, `youtube_video_id`, `startTime`, `endTime`, `matchesVideo`, `YOUTUBE_API_KEY`, and the recommendation service names.

- Delete the lecture player and its use from the student lecture detail page. Remove video embeds and thumbnails from both student lecture pages. Remove playback request options from `useChat.ts` and `chat-stream.ts`, timestamp citations from `useChat.ts` and `MessageBubble.tsx`, and video and timing fields from student-facing frontend types and lecture queries.
- Remove `LecturePlaybackInput`, playback arguments, lecture video fields and chat-source timing from the shared GraphQL schema and the chat and lecture resolvers. Remove the corresponding REST parsing and response fields in `chat.routes.ts`. Keep document page, slide or section locators through a source projection that excludes timed metadata.
- Remove playback context and matching from `chat.service.ts`, `lecture-transcript.service.ts`, `concept-application.service.ts` and `source-framework-application.service.ts`. Remove YouTube validation and app writes from the lecture service and its admin create and edit forms. Existing physical columns and numbered migrations are retained for schema compatibility and migration integrity.
- The current `TranscriptManager` and `TranscriptContents` use `transcript.routes.ts` and the independent transcript tables. The dataset controller separately handles `.srt` and `.vtt` and currently rejects uploads marked `TRANSCRIPT`. Point the admin Lecture Transcript workflow at versioned dataset ingestion for `.txt`, `.srt`, and `.vtt`, so the text contributes to the same pinned corpus as documents.
- Remove the unused video recommendation and YouTube search services and their env settings. Replace or remove the playback fixtures in the video-specific Node tests and affected lecture fixtures. Keep subtitle parsing, time-independent transcript ingestion and unrelated avatar media.
