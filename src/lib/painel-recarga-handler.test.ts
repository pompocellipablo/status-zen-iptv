import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as contract from "./painel-recarga";

// Execute the EXISTING handler with an in-memory database, fake owner and
// injected provider. No environment secrets, production SQL or network I/O.
type Row = Record<string, unknown>;
type QueryResult = { data: Row | Row[] | null; error: Row | null };
type Query = {
  select: () => Query; eq: (key: string, value: unknown) => Query;
  in: (key: string, values: unknown[]) => Query; gt: (key: string, value: string) => Query;
  order: () => Query; limit: (value: number) => Query;
  maybeSingle: () => Query; single: () => Query;
  insert: (value: Row) => Query; update: (value: Row) => Query;
  then: (resolve: (value: QueryResult) => void) => void;
};
const options = {
  months: 6, dueDate: "2026-12-29", financialDueDate: "2027-05-29",
  cost: 8.5, monthlyPaid: 0, prevPaid: 30, paymentAmount: 180,
  paymentCost: 51, paymentConfirmed: true,
};
function fixture(http = 200) {
  const client: Row = { id: "offline-client", name: "Antônio Garcia", login: "AntonioGarcia",
    server: "Now", due_date: "2026-11-29", financial_due_date: "2026-11-29",
    access_type: "padrao", paid: 35, prev_paid: 30, cost: 8.5, prev_cost: 8.5 };
  const tables: Record<string, Row[]> = { clients: [client], payments: [], referral_rewards: [],
    settings: [{ id: "default", panel_overdue_enabled: true }], external_renewal_jobs: [],
    server_credit_movements: [{ server: "Now", kind: "initial", quantity: 2, created_at: "2026-11-25T00:00:00Z" }] };
  const sends: { body: unknown; key: string | null }[] = [];
  const settlements: string[] = [];
  let writes = 0;
  let unavailable = false;
  function from(table: string) {
    const filters: ((r: Row) => boolean)[] = [];
    let single = false;
    let limit = Infinity;
    let patch: Row | null = null;
    let insertion: Row | null = null;
    const query: Query = {
      select: () => query,
      eq: (key: string, value: unknown) => { filters.push(r => r[key] === value); return query; },
      in: (key: string, values: unknown[]) => { filters.push(r => values.includes(r[key])); return query; },
      gt: (key: string, value: string) => { filters.push(r => String(r[key]) > value); return query; },
      order: () => query,
      limit: (value: number) => { limit = value; return query; },
      maybeSingle: () => { single = true; return query; },
      single: () => { single = true; return query; },
      insert: (value: Row) => { insertion = value; return query; },
      update: (value: Row) => { patch = value; return query; },
      then: (resolve: (value: { data: Row | Row[] | null; error: Row | null }) => void) => {
        if (unavailable && table === "server_credit_movements") {
          resolve({ data: null, error: { message: "offline ledger" } }); return;
        }
        const rows = tables[table] ?? [];
        if (insertion) {
          rows.push({ ...insertion, id: "offline-job", idempotency_key: "offline-stable-key",
            provider_request_token: null, external_order_id: null }); writes++;
        }
        const found = rows.filter(r => filters.every(f => f(r))).slice(0, limit);
        if (patch) { found.forEach(r => Object.assign(r, patch)); writes++; }
        resolve({ data: single ? found[0] ?? null : found, error: null });
      },
    };
    return query;
  }
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: "c70b3e1f-e5d2-4caf-ae09-019964dbf30e" } }, error: null }) },
    from,
    rpc: async (name: string, args: Row) => {
      const job = tables["external_renewal_jobs"]?.[0];
      if (!job) return { data: null, error: { message: "no job" } };
      if (name === "claim_panel_provider_request") {
        job["provider_request_token"] = args["p_token"];
        return { data: true, error: null };
      }
      // This stub records what the handler delegates to the atomic RPC; SQL
      // guards themselves are tested separately, not simulated as real DB proof.
      settlements.push(name);
      job["state"] = "synced";
      return { data: { ok: true, dueDate: job["new_due_date"], financialDueDate: job["financial_due_date"] }, error: null };
    },
  };
  const source = readFileSync(new URL("../../supabase/functions/painel-recarga-renovar/index.ts", import.meta.url), "utf8")
    .replace(/^import\s+[\s\S]*?\sfrom\s+[^;]+;/gm, "");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let handler: ((r: Request) => Promise<Response>) | undefined;
  const flags = new Set(["PAINEL_RECARGA_ENABLED", "PAINEL_RECARGA_LIVE_ENABLED",
    "PAINEL_RECARGA_ROLLOUT_ENABLED", "PAINEL_RECARGA_GENERAL_ENABLED"]);
  const deno = { env: { get: (key: string) => flags.has(key) ? "true" :
    key === "SUPABASE_URL" ? "http://offline.invalid" :
    ["SUPABASE_ANON_KEY", "PAINEL_RECARGA_TOKEN"].includes(key) ? "offline-placeholder" : undefined },
    serve: (fn: (r: Request) => Promise<Response>) => { handler = fn; } };
  class FixedDate extends Date { constructor() { super("2026-11-26T16:58:00Z"); } }
  const provider = async (_url: string, init: RequestInit) => {
    sends.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get("Idempotency-Key") });
    return new Response(JSON.stringify({ ok: true, pedido_id: "offline-order", resultados: [{
      ok: true, usuario: "AntonioGarcia", ciclos_feitos: 1,
      vencimento_antes: "2026-11-29", vencimento_novo: "2026-12-29",
    }] }), { status: http });
  };
  const run = new Function("createClient", "Deno", "fetch", "Date", ...Object.keys(contract), compiled);
  run(() => db, deno, provider, FixedDate, ...Object.values(contract));
  async function request(mode: string, values: Row = options) {
    assert.ok(handler);
    const response = await handler(new Request("http://offline.invalid/function", { method: "POST",
      headers: { Authorization: "Bearer offline-placeholder", "Content-Type": "application/json" },
      body: JSON.stringify({ mode, clientId: client["id"], expectedDueDate: "2026-11-29", confirm: true, options: values }) }));
    return { http: response.status, body: await response.json() as Row };
  }
  return { tables, sends, settlements, request, writes: () => writes, unavailable: () => { unavailable = true; } };
}

describe("Offline Edge handler — new package flow", () => {
  it("preflight is read-only and final owner confirmation sends exactly one cycle with one atomic settlement", async () => {
    const f = fixture();
    const preview = await f.request("preflight");
    assert.equal(preview.http, 200);
    assert.equal(preview.body["previewOnly"], true);
    assert.equal(preview.body["providerRequestSent"], false);
    assert.equal(f.writes(), 0); assert.equal(f.sends.length, 0);
    const result = await f.request("renew");
    assert.equal(result.http, 200); assert.equal(result.body["renewed"], true);
    assert.equal(result.body["dueDate"], "2026-12-29");
    assert.equal(result.body["financialDueDate"], "2027-05-29");
    assert.deepEqual(f.sends, [{ body: { usuario: "AntonioGarcia", ciclos: 1 }, key: "offline-stable-key" }]);
    assert.deepEqual(f.settlements, ["sync_external_renewal_job"]);
    assert.equal((f.tables["external_renewal_jobs"]?.[0]?.["local_values"] as Row)["paymentAmount"], 180);
    await f.request("renew");
    assert.equal(f.sends.length, 1); assert.equal(f.settlements.length, 1);
  });
  it("without explicit receipt confirmation, a new package never reserves or sends a provider job", async () => {
    const f = fixture();
    const result = await f.request("renew", { ...options, paymentConfirmed: false });
    assert.equal(result.http, 409); assert.equal(f.writes(), 0); assert.equal(f.sends.length, 0);
  });
  it("preflight may preview hypothetical values but never authorizes an unconfirmed receipt", async () => {
    const f = fixture();
    assert.equal((await f.request("preflight", { ...options, paymentConfirmed: false })).http, 200);
    assert.equal((await f.request("renew", { ...options, paymentConfirmed: false })).http, 409);
    assert.equal(f.sends.length, 0); assert.equal(f.writes(), 0);
  });
  it("ledger failure, insufficient balance, a posted receipt and pending referral all block before sending", async () => {
    for (const obstacle of ["ledger", "balance", "payment", "referral"]) {
      const f = fixture();
      if (obstacle === "ledger") f.unavailable();
      if (obstacle === "balance") f.tables["server_credit_movements"] = [];
      if (obstacle === "payment") f.tables["payments"] = [{ client_id: "offline-client", paid_at: "2026-11-26" }];
      if (obstacle === "referral") f.tables["referral_rewards"] = [{ client_id: "offline-client", reward: "mes_gratis", status: "pendente" }];
      assert.equal((await f.request("renew")).http, 409, obstacle);
      assert.equal(f.sends.length, 0, obstacle); assert.equal(f.writes(), 0, obstacle);
    }
  });
  it("202/207/network-provider failures never settle or resend an uncertain package, including check", async () => {
    for (const http of [202, 207, 500]) {
      const f = fixture(http);
      assert.equal((await f.request("renew")).http, 202);
      assert.equal(f.sends.length, 1); assert.equal(f.settlements.length, 0);
      assert.equal((await f.request("renew")).http, 409);
      assert.equal((await f.request("check")).http, 409);
      assert.equal(f.sends.length, 1); assert.equal(f.settlements.length, 0);
    }
  });
});