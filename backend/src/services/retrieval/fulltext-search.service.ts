import { query } from '../../config/database';
import { QnaChunk } from '../../types';
import { logger } from '../../utils/logger';

// Lexical counterpart to vector-search.service.ts's searchChunkCandidates —
// same lecture/version scoping, same shape of result — but ranks by Postgres
// full-text search (search_vector, migration 021) instead of cosine distance.
// Exists to catch near-duplicate-phrasing questions dense embeddings
// under-recall (exact acronyms, code, slide/section numbers — see
// [[rag-audit]] S-R1). Used by searchChunksHybrid (vector-search.service.ts),
// not called directly by the retrieval pipeline.
//
// The stored search_vector omits topic. A Word slide can put its only
// identifying words there. Prefer an exact topic or full query, then
// allow partial matches for questions with extra conversational wording.
// Build the disjunction from PostgreSQL's normalized, quoted lexemes.
export const searchChunksFts = async (
  queryText: string,
  lectureId: number,
  topK = 5,
  datasetVersionId?: number
): Promise<(QnaChunk & { ftsRank: number })[]> => {
  const { rows } = await query<QnaChunk & { ftsRank: number }>(
    `WITH terms AS (
       SELECT websearch_to_tsquery('english', $1) AS exact,
              string_agg(quote_literal(word), ' | ')::tsquery AS any_word
       FROM unnest(tsvector_to_array(to_tsvector('english', $1))) AS word
     ), candidates AS (
       SELECT c.*, setweight(to_tsvector('english', coalesce(topic, '')), 'A') || search_vector AS searchable
       FROM lecture_qna_chunks c CROSS JOIN terms
       WHERE lecture_id = $2
         AND id IN (SELECT chunk_id FROM dataset_version_chunks
                    WHERE version_id = COALESCE($4::int, (SELECT active_version_id FROM lectures WHERE id = $2)))
         AND (search_vector @@ any_word OR to_tsvector('english', coalesce(topic, '')) @@ any_word
              OR lower(topic) = lower(trim($1)))
     )
     SELECT id, lecture_id, topic, question, answer, chunk_text, chunk_index,
            start_time, end_time, keywords, source_locator,
            ts_rank_cd(searchable, exact) + coalesce(ts_rank(searchable, any_word), 0) AS "ftsRank"
     FROM candidates CROSS JOIN terms
     ORDER BY coalesce(lower(topic) = lower(trim($1)), false) DESC, (searchable @@ exact) DESC, "ftsRank" DESC, id
     LIMIT $3`,
    [queryText, lectureId, topK, datasetVersionId ?? null]
  );

  logger.info(`[FTS SEARCH] Lecture #${lectureId}: ${rows.length} lexical matches`);
  return rows;
};
