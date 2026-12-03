import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  panelCheckBatch,
  readHiddenPanelJobIds,
  runPanelCheckBatch,
} from "./panel-job-monitoring.ts";

const job = {
  id: "job-1",
  client_id: "client-1",
  expected_due_date: "2026-12-01",
  state: "waiting",
};

describe("Painel Recarga hidden warnings", () => {
  test("accepts only valid IDs and tolerates corrupted storage", () => {
    assert.deepEqual([...readHiddenPanelJobIds('["job-1","",9,"job-1"]')], ["job-1"]);
    assert.equal(readHiddenPanelJobIds("not-json").size, 0);
    assert.equal(readHiddenPanelJobIds('{"job-1":true}').size, 0);
  });
});

describe("Painel Recarga sequential batch", () => {
  test("keeps only eligible linked jobs and removes duplicate IDs", () => {
    assert.deepEqual(
      panelCheckBatch([
        job,
        job,
        { ...job, id: "job-2", state: "failed" },
        { ...job, id: "job-3", client_id: null },
        { ...job, id: "job-4", state: "external_confirmed" },
      ]).map((item) => item.id),
      ["job-1", "job-4"],
    );
  });

  test("excludes failed, cancelled, review and synced jobs", () => {
    const jobs = ["failed", "cancelled", "needs_review", "synced"].map((state, index) => ({
      ...job,
      id: `terminal-${index}`,
      state,
    }));
    assert.deepEqual(panelCheckBatch(jobs), []);
  });

  test("awaits every check sequentially, continues after failure and reports the summary", async () => {
    const jobs = [job, { ...job, id: "job-2" }, { ...job, id: "job-3", state: "uncertain" }];
    let active = 0;
    const progress: number[] = [];
    const summary = await runPanelCheckBatch(
      jobs,
      async (current) => {
        active += 1;
        assert.equal(active, 1);
        await Promise.resolve();
        active -= 1;
        if (current.id === "job-2") throw new Error("temporary failure");
        return {
          renewed: current.id === "job-1",
          pending: current.id !== "job-1",
          failed: false,
          message: "ok",
        };
      },
      (checked) => progress.push(checked),
    );
    assert.deepEqual(summary, { confirmed: 1, pending: 1, failed: 1 });
    assert.deepEqual(progress, [1, 2, 3]);
  });
});
