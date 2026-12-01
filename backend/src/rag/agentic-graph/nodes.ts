// Node implementations for the agentic graph.
//
// Each node is a pure async function of (state) -> partial state update. They
// close over the injected deps and config via makeNodes(), so the same node
// code runs in tests (mock deps) and production (real services). Nodes push a
// human-readable line to `trace` for every decision — that log is the FYP's
// audit trail.
import type { AgenticStateType, NodeUpdate } from './state';
import type { GraphConfig, GraphDeps } from './deps';

export interface AgenticNodes {
  router: (s: AgenticStateType) => Promise<NodeUpdate>;
  greet: (s: AgenticStateType) => Promise<NodeUpdate>;
  clarifier: (s: AgenticStateType) => Promise<NodeUpdate>;
  clarify: (s: AgenticStateType) => Promise<NodeUpdate>;
  transform: (s: AgenticStateType) => Promise<NodeUpdate>;
  expand: (s: AgenticStateType) => Promise<NodeUpdate>;
  retrieve: (s: AgenticStateType) => Promise<NodeUpdate>;
  grade: (s: AgenticStateType) => Promise<NodeUpdate>;
  generate: (s: AgenticStateType) => Promise<NodeUpdate>;
  verify: (s: AgenticStateType) => Promise<NodeUpdate>;
  revise: (s: AgenticStateType) => Promise<NodeUpdate>;
  finalize: (s: AgenticStateType) => Promise<NodeUpdate>;
  insufficient: (s: AgenticStateType) => Promise<NodeUpdate>;
}

// Make the nodes.
export function makeNodes(deps: GraphDeps, config: GraphConfig): AgenticNodes {
  return {
    // Choose the route that handles this question.
    // ── 1. Router ─────────────────────────────────────────────────────────
    async router(s) {
      const route = await deps.classifyRoute(s.question);
      return { route, trace: [`router: route=${route}`] };
    },

    // Return the welcome response for this tutor.
    // ── Greeting branch (no retrieval) ────────────────────────────────────
    async greet(s) {
      const answer = await deps.greet(s.question, s.lectureTitle, s.history);
      return { answer, graphStatus: 'GREETING_ANSWERED', trace: ['greet: returned greeting (no retrieval)'] };
    },

    // Decide whether to ask the student for more detail.
    // ── 1b. Clarity assessor (Clarification agent) ────────────────────────
    async clarifier(s) {
      const { clear, clarification } = await deps.assessClarity(s.question, s.history);
      return {
        clear,
        clarification,
        trace: [`clarifier: clear=${clear}`],
      };
    },

    // Prepare a question that asks the student for missing details.
    // ── Clarification branch: ask the student instead of guessing ─────────
    async clarify(s) {
      return {
        answer: s.clarification,
        graphStatus: 'CLARIFICATION',
        trace: ['clarify: returned clarifying question (no retrieval)'],
      };
    },

    // Rewrite the question in a form suitable for retrieval.
    // ── 2. Query transform (contextualize follow-ups) ─────────────────────
    async transform(s) {
      const retrievalQuery = await deps.transformQuery(
        s.question,
        s.history,
        s.retrieveAttempts,
      );
      const changed = retrievalQuery !== s.question;
      const decomposition = s.retrieveAttempts === 0 && (s.route === 'FACT_QUESTION' || s.route === 'CONTEXTUAL_FOLLOW_UP')
        ? await deps.decomposeQuery?.(retrievalQuery)
        : undefined;
      return {
        retrievalQuery,
        ...(decomposition?.mode === 'DECOMPOSED' ? { decomposition } : {}),
        trace: [
          `transform: attempt=${s.retrieveAttempts} rewritten=${changed}`,
          ...(decomposition?.mode === 'DECOMPOSED' ? [`decompose: handing off ${decomposition.subqueries.length} subqueries`] : []),
        ],
      };
    },

    // Load the expand result.
    // ── 2b. Expand (HyDE + Multi-query) ───────────────────────────────────
    async expand(s) {
      const baseQuery = s.retrievalQuery || s.question;
      const variants = await deps.expandQuery(baseQuery, s.history, s.retrieveAttempts);
      // Safety net: never let expansion drop the base query.
      const retrievalVariants = variants.length > 0 ? variants : [baseQuery];
      return {
        retrievalVariants,
        trace: [`expand: ${retrievalVariants.length} retrieval variant(s)`],
      };
    },

    // Fetch the evidence needed to answer the question.
    // ── 3. Retrieve (embed each variant + fuse + rerank + reorder) ────────
    async retrieve(s) {
      const variants = s.retrievalVariants.length > 0
        ? s.retrievalVariants
        : [s.retrievalQuery || s.question];
      const documents = await deps.retrieve(variants, s.lectureId);
      return {
        documents,
        // Count THIS pass. The grade edge reads the incremented value to
        // decide whether another retrieve→rewrite loop is still allowed.
        retrieveAttempts: s.retrieveAttempts + 1,
        trace: [`retrieve: ${variants.length} variant(s) -> ${documents.length} chunks (pass ${s.retrieveAttempts + 1})`],
      };
    },

    // Grade how well the retrieved documents answer the question.
    // ── 4. Relevance grader (CRAG) ────────────────────────────────────────
    async grade(s) {
      // No candidates at all is trivially INSUFFICIENT — skip the LLM call.
      if (s.documents.length === 0) {
        return { grade: 'INSUFFICIENT', trace: ['grade: no documents -> INSUFFICIENT'] };
      }
      const grade = await deps.gradeDocuments(s.question, s.documents);
      return { grade, trace: [`grade: ${grade}`] };
    },

    // Generate the response for this request.
    // ── 5. Generator (lecture persona) ────────────────────────────────────
    async generate(s) {
      const draft = await deps.generate({
        question: s.question,
        documents: s.documents,
        lectureTitle: s.lectureTitle,
        history: s.history,
        agentProfileName: s.agentProfileName,
      });
      return { draft, trace: ['generate: produced draft'] };
    },

    // Check the result against the expected evidence.
    // ── 6. Verify (groundedness + usefulness) ─────────────────────────────
    async verify(s) {
      const { grounded, unsupportedClaims } = await deps.verifyGrounded(
        s.question,
        s.documents,
        s.draft,
      );
      const useful = await deps.verifyUseful(s.question, s.draft);
      return {
        grounded,
        useful,
        unsupportedClaims,
        trace: [`verify: grounded=${grounded} useful=${useful} unsupported=${unsupportedClaims.length}`],
      };
    },

    // Revise the draft using the verification result.
    // ── 6c. Reviser ───────────────────────────────────────────────────────
    async revise(s) {
      const draft = await deps.revise({
        question: s.question,
        documents: s.documents,
        draft: s.draft,
        unsupportedClaims: s.unsupportedClaims,
      });
      return {
        draft,
        reviseAttempts: s.reviseAttempts + 1,
        trace: [`revise: attempt ${s.reviseAttempts + 1}`],
      };
    },

    // Finalize the nodes data.
    // ── Terminal: accept the current draft as the answer ──────────────────
    async finalize(s) {
      const exhausted = !(s.grounded && s.useful);
      return {
        answer: s.draft,
        trace: [exhausted ? 'finalize: returning best-effort draft (verify not fully passed)' : 'finalize: verified answer'],
      };
    },

    // Return the response used when the evidence is insufficient.
    // ── Terminal: retrieval exhausted, answer honestly ────────────────────
    async insufficient() {
      return {
        answer: config.insufficientAnswer,
        graphStatus: 'NOT_FOUND',
        trace: ['insufficient: retrieval exhausted -> honest no-answer'],
      };
    },
  };
}
