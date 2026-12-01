'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useApolloClient, useMutation, useQuery } from '@apollo/client';
import { AdminPageHero } from '@/components/admin/AdminPageHero';
import {
  GET_GOLDEN_BENCHMARK_LECTURES,
  GET_GOLDEN_CASES,
  GOLDEN_CASE_SUMMARY,
  GENERATE_GOLDEN_DRAFTS,
  REVIEW_GOLDEN_CASE,
  CREATE_GOLDEN_CASE,
  PREPARE_GOLDEN_BENCHMARK,
} from '@/graphql/golden-case.queries';
type Lecture = {
  id: number;
  title: string;
  archived: boolean;
  versions: {
    id: number;
    versionNo: number;
    status: string;
    isActive: boolean;
  }[];
};
type PreparedGold = {
  goldJson: string;
  caseCount: number;
  evaluationIssue: string | null;
};
type GoldenCase = {
  id: number;
  caseKey: string;
  question: string;
  category: string;
  answerable: boolean;
  reviewStatus: string;
  generationMethod: string;
  expectedChunkIds: number[];
};
type GoldenCasePage = {
  goldenBenchmarkCasePage: GoldenCase[];
};
type ReviewAction = 'APPROVED' | 'NEEDS_EVIDENCE' | 'REJECTED' | 'SAVE';
type Draft = {
  question: string;
  category: string;
  answerable: boolean;
  evidence: string;
};
const STATUSES = ['DRAFT', 'APPROVED', 'REJECTED', 'NEEDS_EVIDENCE'];
const CATEGORIES = [
  'factual',
  'conceptual',
  'comparison',
  'compound',
  'follow_up',
  'unsupported',
  'ambiguous',
  'keyword',
  'paraphrase',
];
// Match the case status to its display color.
function badge(status: string) {
  if (status === 'APPROVED') return 'text-[var(--accent)]';
  if (status === 'REJECTED') return 'text-red-700';
  return 'text-[var(--muted)]';
}
const input =
  'mt-1 w-full rounded-control border border-[var(--border)] bg-[var(--card)] px-3 py-2.5 text-label text-[var(--text)]';
// Read unique chunk IDs separated by commas or spaces.
function parseIds(input: string): number[] | null {
  const ids = input
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) return null;
  return [...new Set(ids)];
}
const EMPTY: Draft = { question: '', category: 'unsupported', answerable: false, evidence: '' };
const primary =
  'rounded-control bg-[var(--accent)] px-5 py-2.5 text-label font-semibold text-white disabled:opacity-50';
const secondary =
  'rounded-control border border-[var(--border)] px-5 py-2.5 text-label font-semibold text-[var(--text)] disabled:opacity-50';
const labelStyle = 'block text-label font-semibold text-[var(--text)]';
const card = 'rounded-card bg-[var(--card)] border border-[var(--border)] p-5 mb-5';
const CASES_PER_PAGE = 40;
// Download the approved cases as a JSON file.
function downloadGold(goldJson: string) {
  const url = URL.createObjectURL(new Blob([goldJson], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'gold.json';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// Choose a dataset version for the current lecture.
function VersionPicker({ lecture }: { lecture: Lecture }) {
  const [versionId, setVersionId] = useState('');
  const { versions } = lecture;
  const version = versions.find((v) => String(v.id) === versionId);
  return (
    <>
      <div className={card}>
        <label className={labelStyle}>
          Dataset version
          <select
            aria-label="Dataset version"
            className={input}
            value={versionId}
            disabled={!versions.length}
            onChange={(e) => setVersionId(e.target.value)}
          >
            <option value="">
              {versions.length ? 'Select a dataset version' : 'No dataset versions available'}
            </option>
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                Version {v.versionNo} · ID {v.id}{' · '}
                {v.isActive ? 'Active' : v.status.toLowerCase().replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        </label>
      </div>
      {version && <GoldenCaseBank key={version.id} lectureId={lecture.id} datasetVersionId={version.id} />}
    </>
  );
}
// Load lectures and open the review bank for the selected dataset.
export default function GoldenCasesPage() {
  const [lectureId, setLectureId] = useState('');
  const lectures = useQuery<{
    goldenBenchmarkLectures: Lecture[];
  }>(GET_GOLDEN_BENCHMARK_LECTURES, {
    fetchPolicy: 'cache-and-network',
  });
  const options = lectures.data?.goldenBenchmarkLectures ?? [];
  const selected = options.find((lecture) => String(lecture.id) === lectureId);
  return (
    <div className="max-w-[1180px]">
      <AdminPageHero
        title="Golden Cases"
        subtitle="Review benchmark cases, then generate gold.json for a dataset version."
      />
      <div className={card}>
        <label className={labelStyle}>
          Lecture
          <select
            aria-label="Lecture"
            className={input}
            value={lectureId}
            disabled={!options.length}
            onChange={(e) => setLectureId(e.target.value)}
          >
            <option value="">
              {options.length
                ? 'Select a lecture'
                : lectures.loading
                  ? 'Loading lectures…'
                  : 'No lectures available'}
            </option>
            {options.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title} · ID {l.id}
                {l.archived ? ' · Archived' : ''}
              </option>
            ))}
          </select>
        </label>
        {lectures.error && (
          <p role="alert" className="mt-2 text-label text-red-700">
            {'Could not load lectures. '}
            <button
              type="button"
              className="underline"
              onClick={() => void lectures.refetch().catch(() => undefined)}
            >
              Retry
            </button>
          </p>
        )}
      </div>
      {selected && <VersionPicker key={selected.id} lecture={selected} />}
    </div>
  );
}
// Show the fields shared by new and edited cases.
function CaseFields({ value, onChange }: { value: Draft; onChange: (d: Draft) => void }) {
  return (
    <div className="grid gap-3 md:grid-cols-[1fr_180px_140px]">
      <label className="block text-label font-semibold text-[var(--text)] md:col-span-3">
        Question
        <textarea
          className={input}
          rows={2}
          value={value.question}
          onChange={(e) => onChange({ ...value, question: e.target.value })}
        />
      </label>
      <label className="block text-label font-semibold text-[var(--text)]">
        Expected evidence chunk IDs
        <input
          className={input}
          disabled={!value.answerable}
          value={value.answerable ? value.evidence : ''}
          onChange={(e) => onChange({ ...value, evidence: e.target.value })}
          placeholder={value.answerable ? 'e.g. 101, 102' : 'none (unsupported)'}
        />
      </label>
      <label className="block text-label font-semibold text-[var(--text)]">
        Category
        <select
          className={input}
          value={value.category}
          onChange={(e) => {
            const category = e.target.value;
            onChange({
              ...value,
              category,
              answerable: category === 'unsupported' ? false : value.answerable,
            });
          }}
        >
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2 text-label font-semibold text-[var(--text)] md:mt-7">
        <input
          type="checkbox"
          checked={value.answerable}
          onChange={(e) =>
            onChange({
              ...value,
              answerable: e.target.checked,
              category: e.target.checked && value.category === 'unsupported' ? 'factual' : value.category,
            })
          }
        />
        Answerable
      </label>
    </div>
  );
}
// Review, draft, and export cases for one dataset version.
function GoldenCaseBank({ lectureId, datasetVersionId }: { lectureId: number; datasetVersionId: number }) {
  const [status, setStatus] = useState('');
  const [pageStarts, setPageStarts] = useState<(number | null)[]>([null]);
  const [exportError, setExportError] = useState('');
  const [generationNotice, setGenerationNotice] = useState<{
    error: boolean;
    message: string;
  } | null>(null);
  const [createNotice, setCreateNotice] = useState<{
    error: boolean;
    message: string;
  } | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [editing, setEditing] = useState<{
    id: number;
    value: Draft;
  } | null>(null);
  const [reviewing, setReviewing] = useState<Partial<Record<number, ReviewAction>>>({});
  const [reviewErrors, setReviewErrors] = useState<Record<number, string>>({});
  const [approvalNotice, setApprovalNotice] = useState('');
  const activeReviews = useRef(new Set<number>());
  const refreshFilteredCases = useRef(false);
  const listRevision = useRef(0);
  const reviewRevision = useRef(0);
  const caseSection = useRef<HTMLElement>(null);
  const client = useApolloClient();
  const [gold, setGold] = useState<PreparedGold | null>(null);
  const [preparing, setPreparing] = useState(false);
  const list = useQuery<GoldenCasePage>(GET_GOLDEN_CASES, {
    variables: {
      datasetVersionId,
      status: status || undefined,
      limit: CASES_PER_PAGE + 1,
      afterId: pageStarts[pageStarts.length - 1],
    },
    fetchPolicy: 'cache-and-network',
    notifyOnNetworkStatusChange: true,
  });
  const [generate, gen] = useMutation(GENERATE_GOLDEN_DRAFTS);
  const [create, createState] = useMutation(CREATE_GOLDEN_CASE);
  const page = list.data?.goldenBenchmarkCasePage ?? [];
  const rows = page.slice(0, CASES_PER_PAGE).filter((item) => !status || item.reviewStatus === status);
  const nextPageStart = page.length > CASES_PER_PAGE ? page[CASES_PER_PAGE - 1].id : null;
  // Have the next page ready while the reviewer reads this one.
  useEffect(() => {
    if (nextPageStart === null) return;
    const variables = {
      datasetVersionId,
      status: status || undefined,
      limit: CASES_PER_PAGE + 1,
      afterId: nextPageStart,
    };
    const request = { query: GET_GOLDEN_CASES, variables };
    if (client.readQuery<GoldenCasePage>(request)) return;
    const revision = listRevision.current;
    let cancelled = false;
    void client
      .query<GoldenCasePage>({ ...request, fetchPolicy: 'no-cache' })
      .then(({ data }) => {
        if (!cancelled && revision === listRevision.current) {
          client.writeQuery({ ...request, data });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, datasetVersionId, nextPageStart, status]);
  // Move to the requested page and keep the results in view.
  function changePage(starts: (number | null)[]) {
    setPageStarts(starts);
    caseSection.current?.scrollIntoView({ block: 'start' });
  }
  // Refresh the current page after a change to its contents.
  function refreshCases() {
    void list.refetch().catch(() => undefined);
  }
  // Build the approved case file and its evaluation fingerprint.
  async function onPrepare() {
    const revision = reviewRevision.current;
    setExportError('');
    setPreparing(true);
    try {
      const { data } = await client.query<{
        prepareGoldenBenchmark: PreparedGold;
      }>({
        query: PREPARE_GOLDEN_BENCHMARK,
        variables: { lectureId, datasetVersionId },
        fetchPolicy: 'no-cache',
      });
      if (revision === reviewRevision.current) setGold(data.prepareGoldenBenchmark);
      else setExportError('A case was reviewed during export. Generate gold.json again.');
    } catch (e) {
      setExportError(e instanceof Error ? e.message : 'Could not generate gold.json.');
    } finally {
      setPreparing(false);
    }
  }
  // Draft cases from the selected version's source material.
  async function onGenerate() {
    setGenerationNotice(null);
    try {
      const { data } = await generate({ variables: { lectureId, datasetVersionId } });
      const s = data?.generateGoldenDraftCases;
      setGenerationNotice({
        error: false,
        message: `Drafted ${s?.created ?? 0} new case(s). ${s?.skipped ?? 0} already existed.`,
      });
      const filter = list.observable.variables?.status;
      if (s?.created) {
        listRevision.current++;
        if (!filter || filter === 'DRAFT') refreshCases();
      }
    } catch (e) {
      setGenerationNotice({
        error: true,
        message: e instanceof Error ? e.message : 'Draft generation failed.',
      });
    }
  }
  // Save a manually written case as a draft.
  async function onCreate() {
    setCreateNotice(null);
    const evidence = draft.answerable ? parseIds(draft.evidence) : [];
    if (evidence === null) {
      setCreateNotice({ error: true, message: 'Evidence must be chunk IDs separated by commas or spaces.' });
      return;
    }
    try {
      const r = await create({
        variables: {
          lectureId,
          datasetVersionId,
          question: draft.question.trim(),
          category: draft.category,
          answerable: draft.answerable,
          expectedChunkIds: evidence,
        },
      });
      listRevision.current++;
      setCreateNotice({
        error: false,
        message: `Added ${r.data?.createGoldenCase?.caseKey ?? 'case'} as a draft.`,
      });
      setDraft((current) => (current === draft ? EMPTY : current));
      const filter = list.observable.variables?.status;
      if (!filter || filter === 'DRAFT') refreshCases();
    } catch (e) {
      setCreateNotice({ error: true, message: e instanceof Error ? e.message : 'Could not add the case.' });
    }
  }
  // Save a review and update the case shown in the list.
  async function onReview(c: GoldenCase, action: ReviewAction, edit?: Draft) {
    const { id } = c;
    if (activeReviews.current.has(id)) return;
    setReviewErrors((current) => ({ ...current, [id]: '' }));
    let fields = {};
    if (edit) {
      const evidence = edit.answerable ? parseIds(edit.evidence) : [];
      if (evidence === null) {
        setReviewErrors((current) => ({
          ...current,
          [id]: 'Evidence must be chunk IDs separated by commas or spaces.',
        }));
        return;
      }
      fields = {
        question: edit.question.trim(),
        category: edit.category,
        answerable: edit.answerable,
        expectedChunkIds: evidence,
      };
    }
    const next = action === 'SAVE' ? c.reviewStatus : action;
    activeReviews.current.add(id);
    setApprovalNotice('');
    setReviewing((current) => ({ ...current, [id]: action }));
    try {
      const { data } = await client.mutate<{
        reviewGoldenCase: GoldenCase;
      }>({
        mutation: REVIEW_GOLDEN_CASE,
        variables: { id, status: next, ...fields },
      });
      listRevision.current++;
      if (data?.reviewGoldenCase) {
        const updated = { ...data.reviewGoldenCase, __typename: 'GoldenCaseSummary' };
        client.writeFragment({
          id: client.cache.identify(updated),
          fragment: GOLDEN_CASE_SUMMARY,
          data: updated,
        });
        if (action === 'APPROVED' && updated.reviewStatus === 'APPROVED') {
          setApprovalNotice(`Case ${updated.caseKey} approved.`);
        }
      }
      if (next === 'APPROVED' || c.reviewStatus === 'APPROVED') {
        reviewRevision.current++;
        setGold(null);
      }
      if (edit) setEditing((current) => (current?.id === id && current.value === edit ? null : current));
      if (next !== c.reviewStatus) refreshFilteredCases.current = true;
    } catch (e) {
      setReviewErrors((current) => ({
        ...current,
        [id]: e instanceof Error ? e.message : 'Review update failed.',
      }));
    } finally {
      activeReviews.current.delete(id);
      setReviewing((current) => ({ ...current, [id]: undefined }));
      if (activeReviews.current.size === 0 && refreshFilteredCases.current) {
        refreshFilteredCases.current = false;
        if (list.observable.variables?.status) refreshCases();
      }
    }
  }
  return (
    <>
      <section className={card}>
        <h2 className="text-h3 font-semibold text-[var(--text)]">Gold benchmark</h2>
        <p className="text-caption text-[var(--muted)] mt-2 mb-4">
          Only approved cases are included in gold.json.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={gen.loading}
            onClick={() => void onGenerate()}
            className={secondary}
          >
            {gen.loading ? 'Generating drafts…' : 'Generate drafts'}
          </button>
          <button type="button" disabled={preparing} onClick={() => void onPrepare()} className={primary}>
            {preparing ? 'Generating gold.json…' : 'Generate gold.json'}
          </button>
          {gold && gold.caseCount > 0 && (
            <button type="button" className={secondary} onClick={() => downloadGold(gold.goldJson)}>
              Download gold.json
            </button>
          )}
          <Link className={secondary} href={{ pathname: '/admin/rag-evaluation', query: { lectureId, datasetVersionId } }}>
            Open RAG Evaluation
          </Link>
        </div>
        {generationNotice && (
          <p
            role={generationNotice.error ? 'alert' : 'status'}
            className={`mt-3 text-label ${generationNotice.error ? 'text-red-700' : 'text-[var(--accent)]'}`}
          >
            {generationNotice.message}
          </p>
        )}
        {exportError && (
          <p role="alert" className="mt-3 text-label text-red-700">
            {exportError}
          </p>
        )}
        {gold && (
          <p role="status" className="mt-3 text-label text-[var(--muted)]">
            {gold.caseCount === 0
              ? 'No approved cases for this version. Approve cases to generate gold.json.'
              : `gold.json is ready with ${gold.caseCount} approved cases. ${gold.evaluationIssue ?? ''}`}
          </p>
        )}
      </section>

      <details className={card}>
        <summary className="cursor-pointer text-h3 font-semibold text-[var(--text)]">
          Add a case by hand
        </summary>
        <p className="text-caption text-[var(--muted)] mt-2 mb-4">
          Add paraphrased, compound or unsupported questions. Include unsupported questions to measure retrieval refusals.
          Evidence IDs must belong to the selected dataset version.
        </p>
        <CaseFields value={draft} onChange={setDraft} />
        <button
          type="button"
          disabled={createState.loading || draft.question.trim().length < 5}
          onClick={() => void onCreate()}
          className={`mt-3 ${primary}`}
        >
          {createState.loading ? 'Adding case…' : 'Add case'}
        </button>
        {createNotice && (
          <p
            role={createNotice.error ? 'alert' : 'status'}
            className={`mt-3 text-label ${createNotice.error ? 'text-red-700' : 'text-[var(--accent)]'}`}
          >
            {createNotice.message}
          </p>
        )}
      </details>

      <section ref={caseSection} className="space-y-3" aria-label="Golden cases">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-h3 font-semibold text-[var(--text)]">Cases · dataset ID {datasetVersionId}</h2>
          <label className="text-label text-[var(--text)]">
            Filter
            <select
              aria-label="Filter"
              className="ml-2 rounded-control border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-label text-[var(--text)]"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPageStarts([null]);
                setEditing(null);
              }}
            >
              <option value="">All</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
        </div>
        {approvalNotice && (
          <p role="status" className="text-label font-semibold text-[var(--accent)]">{approvalNotice}</p>
        )}
        {list.loading && !list.data && (
          <p role="status" className="text-label text-[var(--muted)]">
            Loading cases…
          </p>
        )}
        {list.error && (
          <p role="alert" className="text-label text-[var(--text)]">
            {'Could not load cases. '}
            <button type="button" className="underline" onClick={refreshCases}>
              Retry
            </button>
          </p>
        )}
        {!list.loading && !list.error && !rows.length && (
          <div className="rounded-card bg-[var(--card)] border border-[var(--border)] p-6">
            <p className="text-label text-[var(--muted)]">
              No cases{status ? ` with status ${status}` : ''}. Generate drafts or add a case to begin.
            </p>
          </div>
        )}
        {rows.map((c) => (
          <article key={c.id} className="rounded-card bg-[var(--card)] border border-[var(--border)] p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-caption text-[var(--muted)]">
                  <span className={`font-semibold ${badge(c.reviewStatus)}`}>{c.reviewStatus}</span>{' · '}
                  {c.caseKey} · {c.category}
                  {c.answerable ? '' : ' · unsupported'}
                  {c.generationMethod === 'MANUAL' ? ' · manual' : ''} · evidence [
                  {c.expectedChunkIds.join(', ') || 'none'}]
                </p>
                <p className="text-label text-[var(--text)] mt-1 break-words">{c.question}</p>
              </div>
              <div className="flex flex-wrap gap-2 shrink-0">
                {c.reviewStatus !== 'APPROVED' && (
                  <button
                    type="button"
                    disabled={!!reviewing[c.id]}
                    onClick={() => void onReview(c, 'APPROVED')}
                    className={`rounded-control bg-[var(--accent)] px-3 py-1.5 text-caption font-semibold text-white ${reviewing[c.id] === 'APPROVED' ? 'opacity-50' : ''}`}
                  >
                    {reviewing[c.id] === 'APPROVED' ? 'Approving…' : 'Approve'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={!!reviewing[c.id]}
                  onClick={() => void onReview(c, 'NEEDS_EVIDENCE')}
                  className={`rounded-control border border-[var(--border)] px-3 py-1.5 text-caption font-semibold text-[var(--text)] ${reviewing[c.id] === 'NEEDS_EVIDENCE' ? 'opacity-50' : ''}`}
                >
                  {reviewing[c.id] === 'NEEDS_EVIDENCE' ? 'Updating…' : 'Needs evidence'}
                </button>
                <button
                  type="button"
                  disabled={!!reviewing[c.id]}
                  onClick={() => void onReview(c, 'REJECTED')}
                  className={`rounded-control border border-[var(--border)] px-3 py-1.5 text-caption font-semibold text-red-700 ${reviewing[c.id] === 'REJECTED' ? 'opacity-50' : ''}`}
                >
                  {reviewing[c.id] === 'REJECTED' ? 'Rejecting…' : 'Reject'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setEditing(
                      editing?.id === c.id
                        ? null
                        : {
                            id: c.id,
                            value: {
                              question: c.question,
                              category: c.category,
                              answerable: c.answerable,
                              evidence: c.expectedChunkIds.join(', '),
                            },
                          },
                    )
                  }
                  className="rounded-control border border-[var(--border)] px-3 py-1.5 text-caption font-semibold text-[var(--text)]"
                >
                  {editing?.id === c.id ? 'Cancel' : 'Edit'}
                </button>
              </div>
            </div>
            {editing?.id === c.id && (
              <div className="mt-4 border-t border-[var(--border)] pt-4">
                <CaseFields value={editing.value} onChange={(value) => setEditing({ id: c.id, value })} />
                <button
                  type="button"
                  disabled={!!reviewing[c.id] || editing.value.question.trim().length < 5}
                  onClick={() => void onReview(c, 'SAVE', editing.value)}
                  className={`mt-3 rounded-control bg-[var(--accent)] px-5 py-2.5 text-label font-semibold text-white ${reviewing[c.id] === 'SAVE' || editing.value.question.trim().length < 5 ? 'opacity-50' : ''}`}
                >
                  {reviewing[c.id] === 'SAVE' ? 'Saving…' : `Save changes (${c.reviewStatus})`}
                </button>
              </div>
            )}
            {reviewErrors[c.id] && (
              <p role="alert" className="mt-3 text-label text-red-700">
                {reviewErrors[c.id]}
              </p>
            )}
          </article>
        ))}
        {(pageStarts.length > 1 || nextPageStart !== null) && (
          <nav aria-label="Cases pagination" className="flex flex-wrap items-center gap-3 pt-2">
            <button
              type="button"
              className={secondary}
              disabled={pageStarts.length === 1}
              onClick={() => changePage(pageStarts.slice(0, -1))}
            >
              Previous page
            </button>
            <span className="text-label text-[var(--muted)]">Page {pageStarts.length}</span>
            <button
              type="button"
              className={secondary}
              disabled={nextPageStart === null}
              onClick={() => changePage([...pageStarts, nextPageStart])}
            >
              Next page
            </button>
          </nav>
        )}
      </section>
    </>
  );
}
