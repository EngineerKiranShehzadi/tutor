'use client';
import { Suspense, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery } from '@apollo/client';
import { AdminPageHero } from '@/components/admin/AdminPageHero';
import { GET_RAG_BENCHMARK_RUNS, IMPORT_RAG_BENCHMARK } from '@/graphql/rag-benchmark.queries';
import { evaluateGoldenBenchmark, type GoldenBenchmarkScope, type RagBenchmarkRun } from '@/lib/rag-benchmark';
type MetricSet = {
    retrieval?: Record<string, {
        recallAt5: number | null;
        recallAt15: number | null;
        mrr: number | null;
        ndcgAt5: number | null;
    }>;
    human?: Record<string, {
        passRate: number | null;
        reviewed: number;
        unreviewed: number;
    }>;
    citations?: {
        precision: number | null;
        recall: number | null;
    };
    refusal?: {
        unsupportedCorrectRate: number | null;
        falseRefusalRate: number | null;
    };
    latency?: {
        p50Ms: number | null;
        p95Ms: number | null;
    };
    retrievalCapture?: {
        hybridSearchEnabled: boolean;
    };
};
// Format the value as a percentage.
const pct = (value: number | null | undefined) => value == null ? 'Not measured' : (value * 100).toFixed(1) + '%';
const stages = [['vector', 'Vector'], ['hybrid', 'Hybrid'], ['reranked', 'Reranked'], ['dedupSelection', 'Dedup selection'], ['finalContext', 'Final context']];
const primary = 'rounded-control bg-[var(--accent)] px-5 py-2.5 text-label font-semibold text-white disabled:opacity-50';
// Render the evaluation from gold.
function EvaluationFromGold({ onComplete }: {
    onComplete: (run: RagBenchmarkRun) => void;
}) {
    const params = useSearchParams();
    const lectureId = Number(params.get('lectureId'));
    const datasetVersionId = Number(params.get('datasetVersionId'));
    const fingerprint = params.get('fingerprint') ?? '';
    if (!Number.isSafeInteger(lectureId) || lectureId < 1 || !Number.isSafeInteger(datasetVersionId) || datasetVersionId < 1 || !/^[a-f0-9]{64}$/.test(fingerprint)) {
        return <section className="rounded-card bg-[var(--card)] border border-[var(--border)] p-5 mb-5">
   <h2 className="text-h3 font-semibold text-[var(--text)]">Run evaluation</h2>
   <p className="my-3 text-label text-[var(--muted)]">Generate gold.json for a dataset version in Golden Cases to begin.</p>
   <Link href="/admin/golden-cases" className={`${primary} inline-block`}>Open Golden Cases</Link>
  </section>;
    }
    return <RunEvaluation key={`${lectureId}:${datasetVersionId}:${fingerprint}`} scope={{ lectureId, datasetVersionId, fingerprint }} onComplete={onComplete}/>;
}
// Render the run evaluation.
function RunEvaluation({ scope, onComplete }: {
    scope: GoldenBenchmarkScope;
    onComplete: (run: RagBenchmarkRun) => void;
}) {
    const request = useRef<AbortController | null>(null);
    const [running, setRunning] = useState(false);
    const [progress, setProgress] = useState<{
        completed: number;
        total: number;
    } | null>(null);
    const [error, setError] = useState('');
    const [runId, setRunId] = useState<number | null>(null);
    useEffect(() => () => request.current?.abort(), []);
    // Run the RAG evaluation operation.
    async function run() {
        if (request.current)
            return;
        const controller = new AbortController();
        request.current = controller;
        setRunning(true);
        setProgress(null);
        setError('');
        setRunId(null);
        try {
            const result = await evaluateGoldenBenchmark(scope, controller.signal, (completed, total) => setProgress({ completed, total }));
            setRunId(result.id);
            onComplete(result);
        }
        catch (e) {
            if (!controller.signal.aborted)
                setError(e instanceof Error ? e.message : 'Evaluation failed. Please retry.');
        }
        finally {
            request.current = null;
            if (!controller.signal.aborted)
                setRunning(false);
        }
    }
    return <section className="rounded-card bg-[var(--card)] border border-[var(--border)] p-5 mb-5">
  <h2 className="text-h3 font-semibold text-[var(--text)]">Run evaluation</h2>
  <p className="my-3 text-label text-[var(--muted)]">gold.json · Lecture ID {scope.lectureId} · Dataset version ID {scope.datasetVersionId}</p>
  <button type="button" className={primary} disabled={running} onClick={() => void run()}>{running ? 'Running evaluation…' : 'Run evaluation'}</button>
  {running && <p role="status" className="mt-3 text-label text-[var(--muted)]">{progress ? `Measured ${progress.completed} of ${progress.total} cases…` : 'Checking the approved cases and dataset…'}</p>}
  {error && <p role="alert" className="mt-3 text-label text-red-700">{error} <Link href="/admin/golden-cases" className="underline">Golden Cases</Link></p>}
  {runId !== null && <p role="status" className="mt-3 text-label text-[var(--accent)]"><a href={`#benchmark-${runId}`} className="underline">View saved metrics</a></p>}
 </section>;
}
// Render the RAG evaluation page.
export default function RagEvaluationPage() {
    const list = useQuery<{
        ragBenchmarkRuns: RagBenchmarkRun[];
    }>(GET_RAG_BENCHMARK_RUNS, { variables: { limit: 20 }, fetchPolicy: 'cache-and-network' });
    const [label, setLabel] = useState(''), [gold, setGold] = useState(''), [pred, setPred] = useState('');
    const [error, setError] = useState(''), [success, setSuccess] = useState('');
    const [latest, setLatest] = useState<RagBenchmarkRun | null>(null);
    const [upload, busy] = useMutation(IMPORT_RAG_BENCHMARK);
    const saved = list.data?.ragBenchmarkRuns ?? [];
    const rows = latest && !saved.some(run => run.id === latest.id) ? [latest, ...saved] : saved;
    // Submit the current form values.
    async function submit(e: React.FormEvent) {
        e.preventDefault();
        setError('');
        setSuccess('');
        try {
            await upload({ variables: { label: label.trim(), goldJson: gold, predictionsJson: pred } });
            await list.refetch();
            setGold('');
            setPred('');
            setSuccess('Evaluated aggregates saved. Raw question and answer JSON was not stored.');
        }
        catch (e) {
            setError(e instanceof Error ? e.message : 'Benchmark import failed.');
        }
    }
    return <div className="max-w-[1180px]">
  <AdminPageHero title="RAG Evaluation" subtitle="Reviewed golden labels, measured retrieval evidence and reproducible historical results."/>
  <Suspense fallback={<p role="status" className="mb-5 text-label text-[var(--muted)]">Loading evaluation…</p>}>
   <EvaluationFromGold onComplete={run => { setLatest(run); void list.refetch().catch(() => undefined); }}/>
  </Suspense>
  <details className="rounded-card bg-[var(--card)] border border-[var(--border)] p-5 mb-5">
   <summary className="cursor-pointer text-h3 font-semibold text-[var(--text)]">Import a recorded benchmark</summary>
   <p className="text-caption text-[var(--muted)] mt-2 mb-4">Provide paired JSON from a real evaluation run using the Golden RAG evaluation contract. Reports are recalculated on the server. Do not upload student names, personal data or private conversations.</p>
   {error && <p role="alert" className="text-label text-red-700 mb-3">{error}</p>}
   {success && <p role="status" className="text-label text-[var(--accent)] mb-3">{success}</p>}
   <form onSubmit={e => void submit(e)} className="space-y-3">
    <label className="block text-label font-semibold text-[var(--text)]">Benchmark label
     <input className="mt-1 w-full rounded-control border border-[var(--border)] bg-[var(--card)] px-3 py-2.5 text-label text-[var(--text)]" required minLength={3} maxLength={100} value={label} onChange={e => setLabel(e.target.value)} placeholder="English Lecture 1 · November baseline"/>
    </label>
    <label className="block text-label font-semibold text-[var(--text)]">Reviewed gold.json
     <textarea className="mt-1 w-full rounded-control border border-[var(--border)] bg-[var(--card)] px-3 py-2.5 text-label text-[var(--text)] font-mono" rows={3} required value={gold} onChange={e => setGold(e.target.value)} placeholder='{"schemaVersion":1,"cases":[...]}'/>
    </label>
    <label className="block text-label font-semibold text-[var(--text)]">Recorded predictions.json
     <textarea className="mt-1 w-full rounded-control border border-[var(--border)] bg-[var(--card)] px-3 py-2.5 text-label text-[var(--text)] font-mono" rows={3} required value={pred} onChange={e => setPred(e.target.value)} placeholder='{"schemaVersion":1,"cases":[...]}'/>
    </label>
    <button type="submit" disabled={busy.loading} className="rounded-control bg-[var(--accent)] px-5 py-2.5 text-label font-semibold text-white disabled:opacity-50">Validate and save measured result</button>
   </form>
  </details>
  <section className="space-y-4" aria-label="Benchmark history">
   <h2 className="text-h3 font-semibold text-[var(--text)]">Benchmark history</h2>
   {list.loading && !list.data && <p role="status" className="text-label text-[var(--muted)]">Loading benchmark history…</p>}
   {list.error && <p role="alert" className="text-label text-[var(--text)]">Could not load saved benchmarks. <button type="button" className="underline" onClick={() => void list.refetch()}>Retry</button></p>}
   {!list.loading && !list.error && !rows.length && <div className="rounded-card bg-[var(--card)] border border-[var(--border)] p-6"><p className="text-label text-[var(--muted)]">No measured benchmarks saved yet. Accuracy and educational improvement are not measured.</p></div>}
   {rows.map(run => {
            let m: MetricSet = {};
            try {
                m = JSON.parse(run.metrics) as MetricSet;
            }
            catch {
                return <p key={run.id} role="alert">Invalid saved benchmark #{run.id}</p>;
            }
            return <article key={run.id} id={`benchmark-${run.id}`} className="rounded-card bg-[var(--card)] border border-[var(--border)] p-5">
     <div className="flex flex-wrap justify-between items-start gap-3">
      <div><h3 className="text-h3 font-semibold text-[var(--text)]">{run.label}</h3>
       <p className="text-caption text-[var(--muted)] mt-1">{run.caseCount} reviewed questions · {run.answerable} answerable · {run.unsupported} unsupported</p>
      </div><p className="text-caption text-[var(--muted)]">{new Date(run.createdAt).toLocaleDateString('en-GB')}</p>
     </div>
     <div className="mt-4 overflow-x-auto">
      <table aria-label="Retrieval metrics" className="w-full min-w-[420px] text-left text-label text-[var(--text)]">
       <thead className="bg-[var(--surface)]">
        <tr>{['Retrieval stage', 'Recall@5', 'Recall@15', 'MRR', 'nDCG@5'].map(name => <th key={name} scope="col" className="p-2">{name}</th>)}</tr>
       </thead>
       <tbody>{stages.map(([key, name]) => {
                    const metric = m.retrieval?.[key];
                    return <tr key={key} className="border-b border-[var(--border)]">
         <th scope="row" className="p-2">{name}</th>
         {[metric?.recallAt5, metric?.recallAt15, metric?.mrr, metric?.ndcgAt5].map((value, index) => <td key={index} className="p-2">{pct(value)}</td>)}
        </tr>;
                })}</tbody>
      </table>
     </div>
     <div className="mt-4 grid grid-cols-2 md:grid-cols-4 gap-3">
      {[{ name: 'Citation precision', value: pct(m.citations?.precision) },
                    { name: 'Citation recall', value: pct(m.citations?.recall) },
                    { name: 'Answer correctness', value: pct(m.human?.answerCorrect?.passRate) },
                    { name: 'Groundedness', value: pct(m.human?.grounded?.passRate) },
                    { name: m.retrievalCapture ? 'Unsupported retrieval refusal' : 'Unsupported refusal', value: pct(m.refusal?.unsupportedCorrectRate) },
                    { name: 'False refusal', value: pct(m.refusal?.falseRefusalRate) },
                    { name: 'P50 latency', value: m.latency?.p50Ms == null ? 'Not measured' : m.latency.p50Ms + ' ms' },
                    { name: 'P95 latency', value: m.latency?.p95Ms == null ? 'Not measured' : m.latency.p95Ms + ' ms' }].map(metric => <div key={metric.name} className="rounded-control bg-[var(--surface)] p-3">
         <p className="text-caption text-[var(--muted)]">{metric.name}</p>
         <p className="text-label font-semibold text-[var(--text)] mt-1">{metric.value}</p>
        </div>)}
     </div>
     <p className="mt-4 text-caption text-[var(--muted)]">Pinned dataset scope: {run.lectureVersions.join(', ')}</p>
     <p className="mt-2 text-caption text-[var(--muted)]">Human answer reviews: {m.human?.answerCorrect?.reviewed ?? 0} / {run.caseCount}. Educational pre/post learning gains: <strong>not measured</strong>.</p>
    </article>;
        })}
  </section>
  <p className="mt-6 text-caption text-[var(--muted)]">Evaluation results depend on reviewed reference chunks and recorded model outputs. No score represents independent learning improvement or an official university grade.</p>
 </div>;
}
