import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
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

describe("Persistent owner-only dismissal of Painel Recarga notices",()=>{
  const migration=readFileSync(new URL("../../supabase/migrations/20261204143000_panel_job_notice_dismissals.sql",import.meta.url),"utf8");
  const ui=readFileSync(new URL("../routes/_authenticated/renovacoes.tsx",import.meta.url),"utf8");
  test("stores only the dismissed job reference, never deletes provider history",()=>{
    assert.match(migration,/CREATE TABLE IF NOT EXISTS public\.panel_job_notice_dismissals/);
    assert.match(migration,/job_id uuid PRIMARY KEY REFERENCES public\.external_renewal_jobs\(id\)/);
    assert.match(migration,/ENABLE ROW LEVEL SECURITY/);
    assert.match(migration,/Owner views panel notice dismissals/);
    assert.match(migration,/Owner dismisses panel notices/);
    assert.match(migration,/Owner restores panel notices/);
    assert.match(migration,/auth\.uid\(\)/);
    assert.match(migration,/REVOKE ALL .* FROM anon/);
    assert.doesNotMatch(migration,/DELETE FROM public\.external_renewal_jobs/);
  });
  test("one-tap Excluir persists via the owner's database and supports restoring",()=>{
    assert.match(ui,/queryKey:\["panel-job-notice-dismissals"\]/);
    assert.match(ui,/db\.from\("panel_job_notice_dismissals"\)\.insert/);
    assert.match(ui,/db\.from\("panel_job_notice_dismissals"\)\.delete/);
    assert.match(ui,/Excluir notificação de/);
    assert.match(ui,/Notificações excluídas/);
    assert.match(ui,/Restaurar/);
    assert.match(ui,/allOutstandingExternalJobs\.filter\(job => !hiddenJobIds\.has\(job\.id\)\)/);
    assert.doesNotMatch(ui,/setItem\(HIDDEN_PANEL_JOBS_KEY/);
    assert.doesNotMatch(ui,/from\("external_renewal_jobs"\)\.delete/);
  });
});

describe("Verificar todos nunca dispensa automaticamente avisos",()=>{
  const sql=readFileSync(new URL("../../supabase/migrations/20261205083000_preserve_checked_panel_job_notices.sql",import.meta.url),"utf8");
  const ui=readFileSync(new URL("../routes/_authenticated/renovacoes.tsx",import.meta.url),"utf8");
  test("tracks original provider jobs in an owner-only database without changing them",()=>{
    assert.match(sql,/CREATE TABLE IF NOT EXISTS public\.panel_job_notice_checks/);
    assert.match(sql,/job_id uuid PRIMARY KEY REFERENCES public\.external_renewal_jobs\(id\)/);
    assert.match(sql,/ENABLE ROW LEVEL SECURITY/);
    assert.match(sql,/auth\.uid\(\)/);
    assert.match(sql,/REVOKE ALL .* FROM anon/);
    assert.doesNotMatch(sql,/UPDATE public\.external_renewal_jobs/);
    assert.doesNotMatch(sql,/UPDATE public\.clients/);
    assert.doesNotMatch(sql,/DELETE FROM public\.external_renewal_jobs/);
  });
  test("restores four previously hidden synced notices from the Dec 5 batch",()=>{
    for(const id of [
      "96b8f82f-9974-4c21-bae1-d1fa289ddf90",
      "9cb5d135-a35d-40c6-a066-5c9a15151eac",
      "8a0289bc-ef08-4802-9a0d-c8e099554eac",
      "0698a380-da8f-40f6-a815-863c485a905a",
    ])assert.ok(sql.includes(id));
    assert.match(sql,/AND j\.state='synced'/);
    assert.match(sql,/ON CONFLICT\(job_id\) DO NOTHING/);
  });
  test("stores notices before checking and reads tracked synced jobs in addition to pending",()=>{
    assert.match(ui,/queryKey:\["panel-job-notice-checks"\]/);
    assert.match(ui,/db\.from\("panel_job_notice_checks"\)\.upsert/);
    assert.match(ui,/await keepCheckedNotices\(snapshot\)/);
    assert.match(ui,/await keepCheckedNotices\(\[job\]\)/);
    assert.match(ui,/\.neq\("state","synced"\)/);
    assert.match(ui,/\.in\("id",checkedIds\)/);
    assert.match(ui,/Pedido confirmado e sincronizado\. Este aviso permanece até você clicar em Excluir/);
    assert.match(ui,/job\.state==="synced"/);
    assert.match(ui,/noticeDismissalMutation\.mutate\(\{kind:"delete",jobId:job\.id\}\)/);
    assert.doesNotMatch(ui,/from\("external_renewal_jobs"\)\.delete/);
  });
  test("modal locks scrolling and renders manual-renewal errors where the user can see them",()=>{
    assert.match(ui,/import \{ createPortal \} from "react-dom"/);
    assert.match(ui,/body\.style\.position="fixed"/);
    assert.match(ui,/html\.style\.overflow="hidden"/);
    assert.match(ui,/window\.scrollTo\(0,y\)/);
    assert.match(ui,/return createPortal\(/);
    assert.match(ui,/aria-modal="true" aria-labelledby="renew-modal-title"/);
    assert.match(ui,/!onConfirmPilot&&feedback&&/);
    assert.match(ui,/role="alert"/);
    assert.match(ui,/Processando a renovação; não clique novamente/);
  });
});
