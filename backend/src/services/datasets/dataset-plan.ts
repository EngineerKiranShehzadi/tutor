// Pure matching logic for dataset updates — no DB, no I/O, so every rule can
// be unit-tested directly. dataset-version.service.ts feeds it the parsed file
// and the lecture's currently-active Q&As and acts on the result.
//
// Identity rules (a file row is matched to an existing Q&A of the SAME lecture):
//  1. A row carrying a qa_id is that Q&A. Unknown Excel IDs remain an error;
//     internally generated document rows may carry deterministic source IDs.
//  2. A row without qa_id matches only on an exact, unique question
//     (whitespace-normalised). Zero matches => a new Q&A.
//  3. If a question is not unique — several existing Q&As or several file rows
//     share it — the row is matched ONLY to an existing Q&A whose content is
//     identical (so the match can never overwrite anything). Rows left over
//     are new Q&As if every existing candidate was already consumed by an
//     identical row; otherwise the match is ambiguous and the whole upload is
//     rejected. We never guess which Q&A an edited row was meant to replace.
// Editing the text of a question therefore needs its qa_id.

export interface QaFields {
  topic: string | null;
  question: string;
  answer: string;
  start_time: string | null;
  end_time: string | null;
  keywords: string | null;
  llm_name: string | null;
}

export interface FileRow extends QaFields {
  qaId: string | null;
  /** Internal source-format marker; only documentToRows sets this. */
  isDocumentChunk?: boolean;
  isDocumentAtomic?: boolean;
  // 1-based spreadsheet row number (header is row 1) — only for messages.
  sheetRow: number;
}

export interface ActiveQa {
  qaId: string;
  fields: QaFields;
}

export interface RowMatch {
  rowIndex: number;
  qaId: string;
  isNew: boolean;
}

export interface MatchResult {
  matches: RowMatch[];
  errors: string[];
}

// Normalize the question key.
export const normalizeQuestionKey = (q: string): string => q.trim().replace(/\s+/g, ' ');

// Check whether the dataset fields match.
export const fieldsEqual = (a: QaFields, b: QaFields): boolean =>
  a.topic === b.topic &&
  a.question === b.question &&
  a.answer === b.answer &&
  a.start_time === b.start_time &&
  a.end_time === b.end_time &&
  a.keywords === b.keywords &&
  a.llm_name === b.llm_name;

// Match the rows.
export const matchRows = (
  fileRows: FileRow[],
  activeQas: ActiveQa[],
  newQaId: () => string
): MatchResult => {
  const errors: string[] = [];
  const matchByRow = new Map<number, RowMatch>();
  const activeById = new Map(activeQas.map(q => [q.qaId, q]));
  const claimed = new Set<string>();

  // 1. Explicit qa_ids.
  fileRows.forEach((row, i) => {
    if (!row.qaId) return;
    if (!activeById.has(row.qaId) && row.isDocumentChunk) {
      // Document IDs are deterministic, source-scoped identities. On an
      // upgrade from older random IDs, reuse only an exact question+locator
      // match; otherwise create the deterministic ID as a new row. Multiple
      // old matches are ambiguous and still fail closed.
      const candidates = activeQas.filter(q =>
        !claimed.has(q.qaId) && normalizeQuestionKey(q.fields.question) === normalizeQuestionKey(row.question) &&
        q.fields.start_time === row.start_time
      );
      if (candidates.length === 1) {
        claimed.add(candidates[0].qaId);
        matchByRow.set(i, { rowIndex: i, qaId: candidates[0].qaId, isNew: false });
      } else if (candidates.length === 0) {
        if (claimed.has(row.qaId)) {
          errors.push(`Row ${row.sheetRow}: document source identity "${row.qaId}" appears more than once in the file`);
          return;
        }
        claimed.add(row.qaId);
        matchByRow.set(i, { rowIndex: i, qaId: row.qaId, isNew: true });
      } else {
        errors.push(`Row ${row.sheetRow}: document source identity matches multiple active rows at the same location`);
      }
      return;
    }
    if (!activeById.has(row.qaId)) {
      errors.push(`Row ${row.sheetRow}: qa_id "${row.qaId}" does not exist in this lecture's dataset`);
      return;
    }
    if (claimed.has(row.qaId)) {
      errors.push(`Row ${row.sheetRow}: qa_id "${row.qaId}" appears more than once in the file`);
      return;
    }
    claimed.add(row.qaId);
    matchByRow.set(i, { rowIndex: i, qaId: row.qaId, isNew: false });
  });

  // 2./3. Rows without qa_id, grouped by question.
  const groups = new Map<string, number[]>();
  fileRows.forEach((row, i) => {
    if (row.qaId) return;
    const key = normalizeQuestionKey(row.question);
    const g = groups.get(key);
    if (g) g.push(i); else groups.set(key, [i]);
  });

  const activeByQuestion = new Map<string, ActiveQa[]>();
  for (const q of activeQas) {
    if (claimed.has(q.qaId)) continue; // already taken by an explicit qa_id row
    const key = normalizeQuestionKey(q.fields.question);
    const g = activeByQuestion.get(key);
    if (g) g.push(q); else activeByQuestion.set(key, [q]);
  }

  for (const [key, rowIdxs] of groups) {
    const candidates = activeByQuestion.get(key) ?? [];

    if (candidates.length === 0) {
      for (const i of rowIdxs) matchByRow.set(i, { rowIndex: i, qaId: newQaId(), isNew: true });
      continue;
    }

    if (rowIdxs.length === 1 && candidates.length === 1) {
      const i = rowIdxs[0];
      claimed.add(candidates[0].qaId);
      matchByRow.set(i, { rowIndex: i, qaId: candidates[0].qaId, isNew: false });
      continue;
    }

    // Non-unique question: only identical-content matches are safe.
    const free = [...candidates];
    const leftover: number[] = [];
    for (const i of rowIdxs) {
      const at = free.findIndex(c => fieldsEqual(c.fields, fileRows[i]));
      if (at === -1) { leftover.push(i); continue; }
      const [taken] = free.splice(at, 1);
      claimed.add(taken.qaId);
      matchByRow.set(i, { rowIndex: i, qaId: taken.qaId, isNew: false });
    }
    if (leftover.length === 0) continue;
    if (free.length === 0) {
      // Every existing Q&A with this question is accounted for by an identical
      // row, so the remaining rows can only be additions.
      for (const i of leftover) matchByRow.set(i, { rowIndex: i, qaId: newQaId(), isNew: true });
      continue;
    }
    const rowsTxt = leftover.map(i => fileRows[i].sheetRow).join(', ');
    errors.push(
      `Row(s) ${rowsTxt}: the question "${truncate(key)}" matches ${candidates.length} existing Q&A(s) and the match is ambiguous — ` +
      `add the qa_id (export the current dataset to get it) instead of relying on the question text`
    );
  }

  if (errors.length > 0) return { matches: [], errors };
  const matches = fileRows.map((_, i) => matchByRow.get(i)!);
  return { matches, errors: [] };
};

// Truncate the dataset plan data.
const truncate = (s: string, n = 70): string => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// ── Possible duplicates (MERGE guardrail) ───────────────────────────────

export interface PossibleDuplicate {
  sheetRow: number;
  newQuestion: string;
  existingQaId: string;
  existingQuestion: string;
}

const JACCARD_THRESHOLD = 0.8;
// Normalize the space.
const normSpace = (s: string): string => s.replace(/\s+/g, ' ').trim();
// Normalize the question.
const normQuestion = (s: string): string =>
  normSpace(s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' '));

// Measure how much the two sets overlap.
const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
};

// Pairs (added file row, carried-over Q&A) that look like the same Q&A with a
// corrected wording: same answer, same question once punctuation/case are
// ignored, or near-identical word sets. Under MERGE both would stay live.
//
// Runs on every dry run, on the request thread, so it must not compare every
// added row with every carried Q&A. Exact matches use hash maps. For the word
// overlap it uses the standard prefix filter for Jaccard: with every word set
// sorted by one global order (rarest word first), two sets with
// Jaccard >= t always share a word within their first |s| - ceil(t·|s|) + 1
// words. Only pairs sharing such a word are scored, which gives exactly the
// same result as the all-pairs scan.
export const findPossibleDuplicates = (
  added: { sheetRow: number; question: string; answer: string }[],
  carried: { qaId: string; question: string; answer: string }[]
): PossibleDuplicate[] => {
  // Prepare the values used in the comparison.
  const prep = <T extends { question: string; answer: string }>(x: T) => {
    const q = normQuestion(x.question);
    return { x, q, a: normSpace(x.answer), words: new Set(q.split(' ').filter(Boolean)) };
  };
  const existing = carried.map(prep);

  const freq = new Map<string, number>();
  for (const e of existing) for (const w of e.words) freq.set(w, (freq.get(w) ?? 0) + 1);
  // Build the ordered value.
  const ordered = (words: Set<string>): string[] =>
    [...words].sort((x, y) => (freq.get(x) ?? 0) - (freq.get(y) ?? 0) || (x < y ? -1 : x > y ? 1 : 0));
  // (- 1e-9: a float rounding up here would shorten the prefix and miss pairs)
  const prefixLen = (n: number): number => n - Math.ceil(JACCARD_THRESHOLD * n - 1e-9) + 1;

  const byAnswer = new Map<string, number[]>();
  const byQuestion = new Map<string, number[]>();
  const byPrefixWord = new Map<string, number[]>();
  // Push the dataset plan data.
  const push = (m: Map<string, number[]>, k: string, i: number) => { const l = m.get(k); if (l) l.push(i); else m.set(k, [i]); };
  existing.forEach((e, i) => {
    push(byAnswer, e.a, i);
    push(byQuestion, e.q, i);
    if (e.words.size > 0) for (const w of ordered(e.words).slice(0, prefixLen(e.words.size))) push(byPrefixWord, w, i);
  });

  const out: PossibleDuplicate[] = [];
  for (const n of added.map(prep)) {
    const hits = new Set<number>([...(byAnswer.get(n.a) ?? []), ...(byQuestion.get(n.q) ?? [])]);
    if (n.words.size > 0) {
      for (const w of ordered(n.words).slice(0, prefixLen(n.words.size))) {
        for (const i of byPrefixWord.get(w) ?? []) {
          if (!hits.has(i) && jaccard(n.words, existing[i].words) >= JACCARD_THRESHOLD) hits.add(i);
        }
      }
    }
    // Same order as the all-pairs scan: file order, then carried order.
    for (const i of [...hits].sort((x, y) => x - y)) {
      const e = existing[i];
      out.push({ sheetRow: n.x.sheetRow, newQuestion: n.x.question, existingQaId: e.x.qaId, existingQuestion: e.x.question });
    }
  }
  return out;
};
