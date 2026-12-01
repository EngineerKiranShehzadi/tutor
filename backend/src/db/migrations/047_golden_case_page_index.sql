-- Read each version's unfiltered case pages in ID order.
CREATE INDEX IF NOT EXISTS idx_golden_cases_version_id
  ON golden_benchmark_cases (dataset_version_id, id);
