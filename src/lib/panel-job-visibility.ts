/** State and date fields needed to decide which provider jobs still need attention. */
export type PanelJobForVisibility = {
  client_id: string | null;
  expected_due_date: string;
  state: string;
};
export type ClientForPanelVisibility = {
  id: string;
  due_date: string;
};

/**
 * Never automatically remove an external order notice just because the
 * linked client was renewed manually or the provider returned a new state.
 * The owner explicitly dismisses individual notices in a separate,
 * persistent database table; this helper cannot hide one.
 *
 * The original job and idempotency key remain untouched for audit/checks.
 */
export function visiblePanelJobs<T extends PanelJobForVisibility>(
  jobs: readonly T[],
  _clients: readonly ClientForPanelVisibility[],
): T[] {
  return [...jobs];
}
