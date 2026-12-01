import { getAccessToken, refreshAccessToken } from './auth-token';

export interface GoldenBenchmarkScope {
  lectureId: number;
  datasetVersionId: number;
  fingerprint?: string;
}

export interface RagBenchmarkRun {
  id: number;
  label: string;
  caseCount: number;
  answerable: number;
  unsupported: number;
  lectureVersions: string[];
  metrics: string;
  createdAt: string;
}

type EvaluationUpdate =
  | { type: 'progress'; completed: number; total: number }
  | { type: 'result'; run: RagBenchmarkRun }
  | { type: 'error'; message: string };

// Evaluate the golden benchmark.
export async function evaluateGoldenBenchmark(
  scope: GoldenBenchmarkScope,
  signal: AbortSignal,
  onProgress: (completed: number, total: number) => void,
): Promise<RagBenchmarkRun> {
  // Send the prepared payload to the receiver.
  const send = (token: string | null) => fetch(`${process.env.NEXT_PUBLIC_API_URL ?? ''}/rag-benchmarks/evaluate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/x-ndjson',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(scope),
    signal,
  });

  let response = await send(getAccessToken());
  if (response.status === 401) {
    const token = await refreshAccessToken();
    if (token) response = await send(token);
  }
  if (!response.ok || !response.body) {
    const error = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(error?.message ?? 'Could not start RAG evaluation.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line) continue;
        const update = JSON.parse(line) as EvaluationUpdate;
        if (update.type === 'progress') onProgress(update.completed, update.total);
        else if (update.type === 'result') return update.run;
        else if (update.type === 'error') throw new Error(update.message);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  throw new Error('The evaluation connection ended early. Check benchmark history before retrying.');
}
