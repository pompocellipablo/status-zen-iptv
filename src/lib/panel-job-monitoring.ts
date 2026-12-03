export const PANEL_CHECKABLE_STATES = [
  "created",
  "waiting",
  "uncertain",
  "external_confirmed",
] as const;

export type PanelCheckJob = {
  id: string;
  client_id: string | null;
  expected_due_date: string;
  state: string;
};

export type PanelCheckResult = {
  renewed: boolean;
  pending: boolean;
  failed: boolean;
  message: string;
};

/** Invalid or unavailable browser storage fails open visually: no warning disappears. */
export function readHiddenPanelJobIds(raw: string | null): Set<string> {
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter(
        (id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200,
      ),
    );
  } catch {
    return new Set();
  }
}

/** A batch is a snapshot, with each concrete job checked at most once. */
export function panelCheckBatch<T extends PanelCheckJob>(jobs: readonly T[]): T[] {
  const seen = new Set<string>();
  const snapshot: T[] = [];
  for (const job of jobs) {
    if (
      !job.client_id ||
      !(PANEL_CHECKABLE_STATES as readonly string[]).includes(job.state) ||
      seen.has(job.id)
    )
      continue;
    seen.add(job.id);
    snapshot.push(job);
  }
  return snapshot;
}

export async function runPanelCheckBatch<T extends PanelCheckJob>(
  jobs: readonly T[],
  check: (job: T) => Promise<PanelCheckResult>,
  onProgress: (checked: number, total: number) => void,
) {
  const snapshot = panelCheckBatch(jobs);
  const summary = { confirmed: 0, pending: 0, failed: 0 };
  for (let index = 0; index < snapshot.length; index += 1) {
    onProgress(index + 1, snapshot.length);
    const job = snapshot[index];
    if (!job) continue;
    try {
      const result = await check(job);
      if (result.failed) summary.failed += 1;
      else if (result.renewed) summary.confirmed += 1;
      else summary.pending += 1;
    } catch {
      summary.failed += 1;
    }
  }
  return summary;
}
