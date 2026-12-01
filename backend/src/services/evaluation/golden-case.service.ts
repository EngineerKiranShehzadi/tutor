import { createHash } from 'crypto';
import { query } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';

// Golden benchmark CASES — the reviewed question bank that feeds the
// deterministic evaluator. A case is drafted from a pinned dataset version's
// own chunks (never from retrieval), reviewed by a human, and only an APPROVED
// case is exported as benchmark truth. See migration 045.

const VALID_CATEGORIES = new Set([
  'factual', 'conceptual', 'comparison', 'compound', 'follow_up',
  'unsupported', 'ambiguous', 'keyword', 'paraphrase',
]);
const VALID_STATUSES = new Set(['DRAFT', 'APPROVED', 'REJECTED', 'NEEDS_EVIDENCE']);

// Require a positive integer for an ID.
const posInt = (v: number, name: string): number => {
  if (!Number.isSafeInteger(v) || v < 1) throw new AppError(`Invalid ${name}`, 400);
  return v;
};

export interface GoldenCase {
  id: number;
  caseKey: string;
  lectureId: number;
  datasetVersionId: number;
  question: string;
  expectedAnswer: string | null;
  expectedChunkIds: number[];
  sourceChunkIds: number[];
  category: string;
  answerable: boolean;
  reviewStatus: string;
  generationMethod: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export type GoldenCaseSummary = Pick<GoldenCase, 'id' | 'caseKey' | 'question' | 'category'
  | 'answerable' | 'reviewStatus' | 'generationMethod' | 'expectedChunkIds'>;

interface GoldenCaseSummaryRow {
  id: string | number;
  case_key: string;
  question: string;
  expected_chunk_ids: number[];
  category: string;
  answerable: boolean;
  review_status: string;
  generation_method: string;
}

interface GoldenCaseRow extends GoldenCaseSummaryRow {
  lecture_id: number;
  dataset_version_id: number;
  expected_answer: string | null;
  source_chunk_ids: number[];
  reviewed_by: string | null;
  reviewed_at: Date | null;
  created_at: Date;
}

// Map the fields shown in the review list.
const mapSummary = (r: GoldenCaseSummaryRow): GoldenCaseSummary => ({
  id: Number(r.id),
  caseKey: r.case_key,
  question: r.question,
  expectedChunkIds: (r.expected_chunk_ids ?? []).map(Number),
  category: r.category,
  answerable: r.answerable === true,
  reviewStatus: r.review_status,
  generationMethod: r.generation_method,
});

// Include the additional fields needed for editing and export.
const map = (r: GoldenCaseRow): GoldenCase => ({
  ...mapSummary(r),
  lectureId: Number(r.lecture_id),
  datasetVersionId: Number(r.dataset_version_id),
  expectedAnswer: r.expected_answer ?? null,
  sourceChunkIds: (r.source_chunk_ids ?? []).map(Number),
  reviewedBy: r.reviewed_by ?? null,
  reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
  createdAt: new Date(r.created_at).toISOString(),
});

// Deterministic, stable per-version id so re-drafting never renames a case and
// never clashes across versions.
const caseKey = (lectureId: number, datasetVersionId: number, qaId: string): string =>
  `L${lectureId}-V${datasetVersionId}-${createHash('sha256').update(qaId).digest('hex').slice(0, 8)}`;

// Manual cases key on the normalised question (own 'manual:' namespace, so it
// never collides with a draft's qa_id hash): re-adding the same question to the
// same version is reported as a duplicate instead of creating a second case.
const manualCaseKey = (lectureId: number, datasetVersionId: number, question: string): string =>
  `L${lectureId}-V${datasetVersionId}-m${createHash('sha256')
    .update('manual:' + question.trim().toLowerCase().replace(/\s+/g, ' '))
    .digest('hex').slice(0, 8)}`;

// Check that evidence contains distinct positive chunk IDs.
const validEvidence = (ids: unknown): ids is number[] =>
  Array.isArray(ids) && ids.every(x => Number.isSafeInteger(x) && (x as number) >= 1) && new Set(ids).size === ids.length;

// Expected evidence must be chunks of the case's PINNED dataset version.
// Otherwise retrieval on that version can never return them and the case
// silently scores 0 recall instead of being caught at review time.
async function assertEvidenceInVersion(datasetVersionId: number, ids: number[]): Promise<void> {
  if (!ids.length) return;
  const { rows } = await query<{ chunk_id: number }>(
    `SELECT d.chunk_id FROM dataset_version_chunks d
      WHERE d.version_id = $1 AND d.chunk_id = ANY($2::int[])`,
    [datasetVersionId, ids]
  );
  const found = new Set(rows.map(r => Number(r.chunk_id)));
  const missing = ids.filter(id => !found.has(id));
  if (missing.length) {
    throw new AppError(`Chunk ID(s) ${missing.slice(0, 10).join(', ')} are not in dataset version ${datasetVersionId}`, 400);
  }
}

export interface GoldenBenchmarkLecture {
  id: number;
  title: string;
  archived: boolean;
  versions: { id: number; versionNo: number; status: string; isActive: boolean }[];
}

// Load lecture and version options in one query.
export async function listGoldenBenchmarkLectures(): Promise<GoldenBenchmarkLecture[]> {
  const { rows } = await query<GoldenBenchmarkLecture>(
    `SELECT l.id, l.title, (l.archived_at IS NOT NULL) AS archived,
            COALESCE(json_agg(json_build_object(
              'id', v.id, 'versionNo', v.version_no, 'status', v.status,
              'isActive', (v.id = l.active_version_id) IS TRUE
            ) ORDER BY v.version_no DESC) FILTER (WHERE v.id IS NOT NULL), '[]'::json) AS versions
       FROM lectures l
       LEFT JOIN dataset_versions v ON v.lecture_id = l.id AND v.material_kind = 'DATASET'
      GROUP BY l.id
      ORDER BY l.created_at DESC, l.id DESC`,
  );
  return rows;
}

/**
 * Draft benchmark cases from a dataset version's OWN Q&A chunks. Grounded only
 * in that version; evidence is the source chunk IDs (not retrieval). Existing
 * cases for the same (version, case_key) are left untouched — approved cases
 * are never silently rewritten when this is re-run. Only chunks that carry a
 * real authored question are used; synthetic "Source excerpt:" rows (document /
 * subtitle pieces) are skipped and can be added manually.
 */
export async function generateDraftCases(lectureId: number, datasetVersionId: number) {
  posInt(lectureId, 'lectureId');
  posInt(datasetVersionId, 'datasetVersionId');

  // The version must belong to the lecture.
  const owns = await query<{ ok: number }>(
    `SELECT 1 AS ok FROM dataset_versions WHERE id = $1 AND lecture_id = $2`,
    [datasetVersionId, lectureId]
  );
  if (!owns.rows.length) throw new AppError('Dataset version does not belong to this lecture', 404);

  // One case per qa_id; a split answer's pieces become that case's evidence.
  const { rows } = await query<{ qa_id: string; question: string; answer: string; chunk_ids: number[] }>(
    `SELECT c.qa_id,
            min(c.question) AS question,
            string_agg(c.answer, E'\n' ORDER BY c.chunk_index) AS answer,
            array_agg(c.id ORDER BY c.chunk_index) AS chunk_ids
       FROM dataset_version_chunks d
       JOIN lecture_qna_chunks c ON c.id = d.chunk_id
      WHERE d.version_id = $1 AND c.lecture_id = $2
        AND c.qa_id IS NOT NULL
        AND c.question IS NOT NULL
        AND c.question NOT ILIKE 'Source excerpt:%'
      GROUP BY c.qa_id`,
    [datasetVersionId, lectureId]
  );

  const drafts = rows.map(r => ({
    case_key: caseKey(lectureId, datasetVersionId, r.qa_id),
    question: String(r.question ?? '').trim(),
    // Normalize a surrogate that the character cap may have split before JSONB decoding.
    answer: Buffer.from((r.answer ?? '').slice(0, 20000), 'utf8').toString('utf8'),
    chunk_ids: (r.chunk_ids ?? []).map(Number),
    qa_id: r.qa_id,
  }));
  if (!drafts.length) return { datasetVersionId, lectureId, candidateChunks: 0, created: 0, skipped: 0 };

  // Consistent key order also lets concurrent draft requests resolve conflicts in the same order.
  const inserted = await query(
    `INSERT INTO golden_benchmark_cases
         (case_key, lecture_id, dataset_version_id, question, expected_answer,
          expected_chunk_ids, source_chunk_ids, category, answerable,
          review_status, generation_method, generation_metadata)
     SELECT d.case_key, $1, $2, d.question, d.answer, d.chunk_ids, d.chunk_ids,
            'factual', TRUE, 'DRAFT', 'DETERMINISTIC_CHUNK',
            jsonb_build_object('qaId', d.qa_id, 'pieceCount', cardinality(d.chunk_ids))
       FROM jsonb_to_recordset($3::jsonb) AS d(case_key text, question text, answer text, chunk_ids int[], qa_id text)
      ORDER BY d.case_key
     ON CONFLICT (dataset_version_id, case_key) DO NOTHING`,
    [lectureId, datasetVersionId, JSON.stringify(drafts)],
  );

  const created = inserted.rowCount ?? 0;
  const skipped = rows.length - created;
  return { datasetVersionId, lectureId, candidateChunks: rows.length, created, skipped };
}

// Build the shared filter and ID cursor for both case lists.
function casePageFilter(datasetVersionId: number, status: string | undefined, limit: number, afterId?: number | null) {
  posInt(datasetVersionId, 'datasetVersionId');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw new AppError('Limit must be 1–2000', 400);
  if (status !== undefined && !VALID_STATUSES.has(status)) throw new AppError('Invalid review status', 400);
  const params: unknown[] = [datasetVersionId];
  const conditions = ['dataset_version_id = $1'];
  if (status) {
    params.push(status);
    conditions.push(`review_status = $${params.length}`);
  }
  if (afterId != null) {
    params.push(posInt(afterId, 'afterId'));
    conditions.push(`id > $${params.length}`);
  }
  params.push(limit);
  return { clause: `WHERE ${conditions.join(' AND ')} ORDER BY id LIMIT $${params.length}`, params };
}

// Load complete cases for callers that need answers and provenance.
export async function listGoldenCases(datasetVersionId: number, status?: string, limit = 500, afterId?: number | null) {
  const { clause, params } = casePageFilter(datasetVersionId, status, limit, afterId);
  const { rows } = await query<GoldenCaseRow>(
    `SELECT * FROM golden_benchmark_cases ${clause}`,
    params
  );
  return rows.map(map);
}

// Load only the fields the admin review page displays.
export async function listGoldenCaseSummaries(datasetVersionId: number, status?: string, limit = 41, afterId?: number | null) {
  const { clause, params } = casePageFilter(datasetVersionId, status, limit, afterId);
  const { rows } = await query<GoldenCaseSummaryRow>(
    `SELECT id, case_key, question, expected_chunk_ids, category, answerable, review_status, generation_method
       FROM golden_benchmark_cases ${clause}`,
    params
  );
  return rows.map(mapSummary);
}

/**
 * Human review decision for one draft case. Records who/when and lets the
 * reviewer correct the question, category, answerability and expected evidence.
 * Approval is gated: an answerable approved case must carry at least one
 * expected chunk; an unsupported case must carry none.
 */
export async function reviewGoldenCase(
  reviewerId: string,
  id: number,
  input: {
    status: string;
    question?: string;
    category?: string;
    answerable?: boolean;
    expectedChunkIds?: number[];
  }
): Promise<GoldenCase> {
  posInt(id, 'id');
  if (!VALID_STATUSES.has(input.status)) throw new AppError('Invalid review status', 400);
  if (input.category !== undefined && !VALID_CATEGORIES.has(input.category)) throw new AppError('Invalid category', 400);

  const cur = await query<GoldenCaseRow>(`SELECT * FROM golden_benchmark_cases WHERE id = $1`, [id]);
  if (!cur.rows.length) throw new AppError('Golden case not found', 404);
  const existing = map(cur.rows[0]);

  const question = input.question !== undefined ? String(input.question).trim() : existing.question;
  if (question.length < 5) throw new AppError('Question must be at least 5 characters', 400);
  const category = input.category ?? existing.category;
  const answerable = input.answerable ?? existing.answerable;
  const expected = input.expectedChunkIds !== undefined ? input.expectedChunkIds : existing.expectedChunkIds;
  if (!validEvidence(expected)) {
    throw new AppError('expectedChunkIds must be unique positive integers', 400);
  }

  // Integrity rules — enforced at the moment of the decision, not silently.
  if (!answerable && expected.length > 0) throw new AppError('An unsupported case must have no expected chunk IDs', 400);
  if (input.status === 'APPROVED' && answerable && expected.length === 0) {
    throw new AppError('Cannot approve an answerable case with no expected chunk IDs — add evidence or mark NEEDS_EVIDENCE', 400);
  }
  if (input.expectedChunkIds !== undefined) await assertEvidenceInVersion(existing.datasetVersionId, expected);

  const { rows } = await query<GoldenCaseRow>(
    `UPDATE golden_benchmark_cases
        SET review_status = $2, question = $3, category = $4, answerable = $5,
            expected_chunk_ids = $6::int[],
            reviewed_by = $7, reviewed_at = NOW(), updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [id, input.status, question, category, answerable, expected, reviewerId]
  );
  return map(rows[0]);
}

/**
 * Add a case by hand. This is the only way to put an UNSUPPORTED case (a
 * question the lecture cannot answer) or a paraphrased/compound question into
 * the bank — drafts are always answerable. The dashboard import requires both
 * answerable and unsupported cases, so without this an exported gold set could
 * never be saved as an official run. The case starts as DRAFT and still needs
 * an explicit review decision before it exports.
 */
export async function createGoldenCase(
  creatorId: string,
  input: {
    lectureId: number;
    datasetVersionId: number;
    question: string;
    category: string;
    answerable: boolean;
    expectedChunkIds?: number[];
    expectedAnswer?: string | null;
  }
): Promise<GoldenCase> {
  const lectureId = posInt(input.lectureId, 'lectureId');
  const datasetVersionId = posInt(input.datasetVersionId, 'datasetVersionId');
  const question = String(input.question ?? '').trim();
  if (question.length < 5 || question.length > 2000) throw new AppError('Question must be 5–2000 characters', 400);
  if (!VALID_CATEGORIES.has(input.category)) throw new AppError('Invalid category', 400);
  if (typeof input.answerable !== 'boolean') throw new AppError('answerable must be true or false', 400);
  const expected = input.expectedChunkIds ?? [];
  if (!validEvidence(expected)) throw new AppError('expectedChunkIds must be unique positive integers', 400);
  if (!input.answerable && expected.length > 0) throw new AppError('An unsupported case must have no expected chunk IDs', 400);
  const expectedAnswer = input.expectedAnswer ? String(input.expectedAnswer).trim().slice(0, 20000) || null : null;

  const owns = await query<{ ok: number }>(
    `SELECT 1 AS ok FROM dataset_versions WHERE id = $1 AND lecture_id = $2`,
    [datasetVersionId, lectureId]
  );
  if (!owns.rows.length) throw new AppError('Dataset version does not belong to this lecture', 404);
  await assertEvidenceInVersion(datasetVersionId, expected);

  const { rows } = await query<GoldenCaseRow>(
    `INSERT INTO golden_benchmark_cases
       (case_key, lecture_id, dataset_version_id, question, expected_answer,
        expected_chunk_ids, source_chunk_ids, category, answerable,
        review_status, generation_method, generation_metadata)
     VALUES ($1,$2,$3,$4,$5,$6::int[],'{}'::int[],$7,$8,'DRAFT',$9,
             jsonb_build_object('createdBy',$10::text))
     ON CONFLICT (dataset_version_id, case_key) DO NOTHING
     RETURNING *`,
    [manualCaseKey(lectureId, datasetVersionId, question), lectureId, datasetVersionId, question,
     expectedAnswer, expected, input.category, input.answerable, 'MANUAL', creatorId]
  );
  if (!rows.length) throw new AppError('This question already exists as a case for this dataset version', 409);
  return map(rows[0]);
}

/**
 * Bulk-approve the DRAFT cases of a dataset version that already satisfy the
 * approval gate (answerable with at least one expected chunk). Convenience for
 * terminal/CI runs; per-case review via reviewGoldenCase stays the norm.
 * reviewerId may be null (recorded as an anonymous faculty approval).
 */
export async function approveAllDrafts(reviewerId: string | null, datasetVersionId: number) {
  posInt(datasetVersionId, 'datasetVersionId');
  const { rows } = await query<{ id: number }>(
    `UPDATE golden_benchmark_cases
        SET review_status = 'APPROVED', reviewed_by = $2, reviewed_at = NOW(), updated_at = NOW()
      WHERE dataset_version_id = $1 AND review_status = 'DRAFT'
        AND answerable = TRUE AND cardinality(expected_chunk_ids) > 0
      RETURNING id`,
    [datasetVersionId, reviewerId]
  );
  return { datasetVersionId, approved: rows.length };
}

/**
 * Build a gold.json object (exact evaluator shape) from the APPROVED cases of a
 * dataset version. This is the committed bridge from the reviewed case bank to
 * the capture adapter / deterministic evaluator — no manual JSON authoring.
 */
export async function exportApprovedGold(datasetVersionId: number) {
  posInt(datasetVersionId, 'datasetVersionId');
  const { rows } = await query<GoldenCaseRow & { reviewer_label: string }>(
    `SELECT g.*, COALESCE(u.name, u.email, g.reviewed_by::text, 'faculty') AS reviewer_label
       FROM golden_benchmark_cases g
       LEFT JOIN users u ON u.id = g.reviewed_by
      WHERE g.dataset_version_id = $1 AND g.review_status = 'APPROVED'
      ORDER BY g.id`,
    [datasetVersionId]
  );
  const cases = rows.map(r => {
    const c = map(r);
    return {
      id: c.caseKey,
      lectureId: c.lectureId,
      datasetVersionId: c.datasetVersionId,
      question: c.question,
      category: c.category,
      answerable: c.answerable,
      expectedChunkIds: c.expectedChunkIds,
      // Reference answer, used only by the optional LLM judge; ignored by the
      // deterministic evaluator's retrieval metrics.
      ...(c.expectedAnswer ? { expectedAnswer: c.expectedAnswer } : {}),
      reviewed: true,
      reviewedBy: String(r.reviewer_label).slice(0, 80),
    };
  });
  return { schemaVersion: 1 as const, cases };
}
