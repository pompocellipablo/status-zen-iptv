import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { visiblePanelJobs } from "./panel-job-visibility.ts";

const cancelled = { id: "order-1", client_id: "client-1", expected_due_date: "2026-11-15", state: "cancelled" };

describe("Painel Recarga: owner chooses which notifications to remove", () => {
  test("keeps cancelled order visible even after a manual renewal changes client due date", () => {
    assert.deepEqual(visiblePanelJobs([cancelled], [{ id: "client-1", due_date: "2026-12-15" }]), [cancelled]);
  });
  test("keeps uncertain, waiting and needs_review jobs regardless of client date", () => {
    const jobs=["uncertain","waiting","needs_review"].map((state,index)=>({
      ...cancelled,id:"job-"+index,state,
    }));
    assert.deepEqual(visiblePanelJobs(jobs,[{id:"client-1",due_date:"2027-01-15"}]),jobs);
  });
  test("keeps a synced job in the notice queue when it was checked previously", () => {
    const synced={...cancelled,state:"synced"};
    assert.deepEqual(visiblePanelJobs([synced],[{id:"client-1",due_date:"2026-12-15"}]),[synced]);
  });
  test("does not hide unlinked or older jobs, or mutate the original array",()=>{
    const jobs=[cancelled,{...cancelled,id:"another",client_id:null}];
    const visible=visiblePanelJobs(jobs,[{id:"client-1",due_date:"2026-12-15"}]);
    assert.deepEqual(visible,jobs);
    assert.notEqual(visible,jobs);
  });
});
