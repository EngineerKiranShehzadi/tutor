'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@apollo/client';
import { btnPrimary, btnRow } from '@/components/admin/buttons';
import { GET_GOLDEN_CASES } from '@/graphql/golden-case.queries';
import { GET_APPROVED_GOLDEN_BENCHMARKS } from '@/graphql/rag-benchmark.queries';
import { evaluateGoldenBenchmark, type RagBenchmarkRun } from '@/lib/rag-benchmark';

type ApprovedBenchmark = {
  lectureId: number;
  title: string;
  datasetVersionId: number;
  versionNo: number;
  status: string;
  caseCount: number;
  answerable: number;
  unsupported: number;
  evaluationIssue: string | null;
};

type ApprovedCase = {
  id: number;
  caseKey: string;
  question: string;
  category: string;
  expectedChunkIds: number[];
};

const CASES_PER_PAGE = 10;

function ApprovedCases({ datasetVersionId }: { datasetVersionId: number }) {
  const [pageStarts, setPageStarts] = useState<(number | null)[]>([null]);
  const list = useQuery<{ goldenBenchmarkCasePage: ApprovedCase[] }>(GET_GOLDEN_CASES, {
    variables: {
      datasetVersionId, status: 'APPROVED', limit: CASES_PER_PAGE + 1, afterId: pageStarts.at(-1),
    },
    fetchPolicy: 'cache-and-network',
  });
  const page = list.data?.goldenBenchmarkCasePage ?? [];
  const next = page.length > CASES_PER_PAGE ? page[CASES_PER_PAGE - 1].id : null;

  if (list.loading && !list.data) return <p role="status">Loading approved cases…</p>;
  if (list.error) return (
    <p role="alert">
      Could not load approved cases. <button type="button" className="underline" onClick={() => void list.refetch().catch(() => undefined)}>Retry</button>
    </p>
  );
  return (
    <>
      {page.length ? (
        <ul className="divide-y divide-[var(--border)]">
          {page.slice(0, CASES_PER_PAGE).map(c => (
            <li key={c.id} className="py-2">
              <p className="break-words text-[var(--text)]">{c.question}</p>
              <p className="text-caption">{c.caseKey} · {c.category}{c.expectedChunkIds.length > 0 && ` · Evidence ${c.expectedChunkIds.join(', ')}`}</p>
            </li>
          ))}
        </ul>
      ) : <p>No approved cases on this page.</p>}
      {(pageStarts.length > 1 || next !== null) && (
        <div className="mt-3 flex items-center gap-2">
          <button type="button" className={btnRow} disabled={pageStarts.length === 1}
            onClick={() => setPageStarts(pageStarts.slice(0, -1))}>Previous</button>
          <button type="button" className={btnRow} disabled={next === null}
            onClick={() => { if (next !== null) setPageStarts([...pageStarts, next]); }}>Next</button>
        </div>
      )}
    </>
  );
}

export function ApprovedGoldenEvaluation({ onComplete }: { onComplete: (run: RagBenchmarkRun) => void }) {
  const params = useSearchParams();
  const linkedLectureId = Number(params.get('lectureId'));
  const linkedVersionId = Number(params.get('datasetVersionId'));
  const linkedFingerprint = params.get('fingerprint');
  const [openedVersion, setOpenedVersion] = useState<number | null>();
  const [runningVersion, setRunningVersion] = useState<number | null>(null);
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null);
  const [feedback, setFeedback] = useState<{ versionId: number; error: string } | { versionId: number; runId: number } | null>(null);
  const request = useRef<AbortController | null>(null);
  const list = useQuery<{ approvedGoldenBenchmarks: ApprovedBenchmark[] }>(GET_APPROVED_GOLDEN_BENCHMARKS, {
    fetchPolicy: 'cache-and-network',
  });
  useEffect(() => () => request.current?.abort(), []);

  async function run(scope: ApprovedBenchmark) {
    if (request.current || scope.evaluationIssue) return;
    const { lectureId, datasetVersionId } = scope;
    const controller = new AbortController();
    request.current = controller;
    setRunningVersion(datasetVersionId);
    setProgress(null);
    setFeedback(null);
    const fingerprint = linkedFingerprint && linkedLectureId === lectureId && linkedVersionId === datasetVersionId
      ? linkedFingerprint : undefined;
    try {
      const result = await evaluateGoldenBenchmark(
        { lectureId, datasetVersionId, fingerprint }, controller.signal,
        (completed, total) => setProgress({ completed, total }),
      );
      setFeedback({ versionId: datasetVersionId, runId: result.id });
      onComplete(result);
      void list.refetch().catch(() => undefined);
    } catch (err) {
      if (!controller.signal.aborted) {
        setFeedback({ versionId: datasetVersionId, error: err instanceof Error ? err.message : 'Evaluation failed. Please retry.' });
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setRunningVersion(null);
    }
  }

  const scopes = list.data?.approvedGoldenBenchmarks ?? [];
  return (
    <section className="mb-5 rounded-card border border-[var(--border)] bg-[var(--card)] p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-h3 font-semibold text-[var(--text)]">Approved Golden Cases</h2>
        <Link href="/admin/golden-cases" className={btnRow}>Open Golden Cases</Link>
      </div>
      {list.loading && !list.data && <p role="status" className="mt-3 text-label text-[var(--muted)]">Loading approved cases…</p>}
      {list.error && (
        <p role="alert" className="mt-3 text-label text-red-700">
          Could not load approved case sets. <button type="button" className="underline" onClick={() => void list.refetch().catch(() => undefined)}>Retry</button>
        </p>
      )}
      {!list.loading && !list.error && !scopes.length && (
        <p className="mt-3 text-label text-[var(--muted)]">Approve cases in Golden Cases to run their evaluation here.</p>
      )}
      {scopes.length > 0 && (
        <ul className="mt-3 divide-y divide-[var(--border)]">
          {scopes.map(scope => {
            const { datasetVersionId } = scope;
            const showingCases = openedVersion === undefined
              ? linkedLectureId === scope.lectureId && linkedVersionId === datasetVersionId
              : openedVersion === datasetVersionId;
            const running = runningVersion === datasetVersionId;
            const result = feedback?.versionId === datasetVersionId ? feedback : null;
            return (
              <li key={datasetVersionId} className="py-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="break-words text-label font-semibold text-[var(--text)]">{scope.title}</h3>
                    <p className="mt-1 text-caption text-[var(--muted)]">
                      Lecture #{scope.lectureId} · Version {scope.versionNo} · Dataset ID {datasetVersionId} · {scope.status.toLowerCase().replaceAll('_', ' ')}
                    </p>
                    <p className="mt-1 text-caption text-[var(--muted)]">
                      {scope.caseCount} approved · {scope.answerable} answerable · {scope.unsupported} unsupported
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" aria-expanded={showingCases} className={btnRow}
                      onClick={() => setOpenedVersion(showingCases ? null : datasetVersionId)}>
                      {showingCases ? 'Hide cases' : 'View cases'}
                    </button>
                    <button type="button" className={btnPrimary} disabled={runningVersion !== null || !!scope.evaluationIssue}
                      onClick={() => void run(scope)}>
                      {running ? 'Running evaluation…' : 'Run evaluation'}
                    </button>
                  </div>
                </div>
                {scope.evaluationIssue && <p className="mt-2 text-caption text-[var(--muted)]">{scope.evaluationIssue}</p>}
                {running && (
                  <p role="status" className="mt-3 text-label text-[var(--muted)]">
                    {progress ? `Measured ${progress.completed} of ${progress.total} cases…` : 'Checking the approved cases and dataset…'}
                  </p>
                )}
                {result && ('error' in result ? (
                  <p role="alert" className="mt-3 text-label text-red-700">{result.error}</p>
                ) : (
                  <p role="status" className="mt-3 text-label text-[var(--accent)]">
                    <a href={`#benchmark-${result.runId}`} className="underline">View saved metrics</a>
                  </p>
                ))}
                {showingCases && (
                  <div className="mt-3 border-t border-[var(--border)] pt-2 text-label text-[var(--muted)]">
                    <ApprovedCases datasetVersionId={datasetVersionId} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
