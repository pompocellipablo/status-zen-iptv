import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { creditBalance, creditCorrection, parseObservedPanelCreditBalance,
  formatObservedPanelCreditBalance, panelCreditObservationNote,
  parsePanelCreditObservationNote, type CreditMovement } from "./server-credits.ts";

const entry = (kind: string, quantity: number, created_at: string): CreditMovement =>
  ({ id: `${kind}-${created_at}`, server: "Five", kind, quantity, created_at });
const initial = entry("initial", 14, "2026-10-13T16:00:00Z");

describe("saldo inicial dos servidores", () => {
  test("14 créditos permanecem 14 após 70 renovações anteriores", () => {
    const history = Array.from({ length: 70 }, () => entry("renewal", -1, "2026-10-12T16:00:00Z"));
    assert.equal(creditBalance([initial, ...history]), 14);
  });
  test("distingue renovações antes e depois do cadastro no mesmo dia", () => {
    assert.equal(creditBalance([
      entry("renewal", -1, "2026-10-13T16:01:00Z"), initial,
      entry("renewal", -1, "2026-10-13T15:59:00Z"),
    ]), 13);
  });
  test("preserva compras, ajustes e renovações posteriores em qualquer ordem", () => {
    assert.equal(creditBalance([
      entry("purchase", 100, "2026-10-12T10:00:00Z"),
      entry("adjustment", 5, "2026-10-12T11:00:00Z"), initial,
      entry("purchase", 10, "2026-10-14T10:00:00Z"),
      entry("adjustment", -2, "2026-10-14T11:00:00Z"),
      entry("renewal", -1, "2026-10-14T12:00:00Z"),
    ]), 21);
  });
  test("saldo inicial zero admite saldo negativo real após renovação", () => {
    assert.equal(creditBalance([{ ...initial, quantity: 0 }, entry("renewal", -1, "2026-10-14T12:00:00Z")]), -1);
  });
  test("sem saldo inicial, o estoque ainda não foi configurado", () => {
    assert.equal(creditBalance([]), 0);
    assert.equal(creditBalance([entry("renewal", -1, "2026-10-12T16:00:00Z")]), 0);
  });
});

describe("correção pelo saldo real do servidor", () => {
  for (const [current, target] of [[28, 14], [14, 20], [14, 0], [14, 14], [-56, 14]]) {
    test(`saldo ${current} corrigido para ${target}`, () => {
      const history = [initial, entry("adjustment", current! - 14, "2026-10-14T10:00:00Z")];
      const delta = creditCorrection(history, target!);
      assert.equal(creditBalance([...history, entry("adjustment", delta, "2026-10-14T11:00:00Z")]), target);
    });
  }
  test("recalcula a diferença com uma renovação recente", () => {
    const history = [initial, entry("renewal", -1, "2026-10-14T10:00:00Z")];
    assert.equal(creditCorrection(history, 14), 1);
  });
  test("não duplica saldo nem aceita valores inválidos", () => {
    assert.equal(creditCorrection([initial], 14), 0);
    for (const target of [-1, 1.5, NaN, Infinity, 1000001]) {
      assert.throws(() => creditCorrection([initial], target));
    }
    assert.throws(() => creditCorrection([], 14));
  });
});

describe("Conciliação de saldo de créditos reais do painel (informação manual)", () => {
  test("conserva 4,14 exatos, utiliza somente 4 ciclos inteiros",()=>{
    const b=parseObservedPanelCreditBalance("4,14");
    assert.deepEqual(b,{exact:4.14,wholeCycles:4,fraction:0.14});
    assert.deepEqual(parseObservedPanelCreditBalance("4.14"),b);
    assert.equal(formatObservedPanelCreditBalance(b!.exact),"4,14");
    assert.equal(parseObservedPanelCreditBalance("1.234,56")?.exact,1234.56);
    assert.equal(parseObservedPanelCreditBalance("1.234,56")?.wholeCycles,1234);
    assert.equal(parsePanelCreditObservationNote(
      panelCreditObservationNote(parseObservedPanelCreditBalance("1.234,56")!,0)),1234.56);
    assert.equal(creditCorrection([initial],b!.wholeCycles),-10);
    const note=panelCreditObservationNote(b!,0,"Saldo confirmado na GF");
    assert.match(note,/Conferência manual do painel: 4,14/);
    assert.match(note,/contabilizados 4 ciclos inteiros/);
    assert.match(note,/fração 0,14 preservada/);
    assert.equal(parsePanelCreditObservationNote(note),4.14);
  });
  test("menos de um crédito integral não autoriza um ciclo técnico",()=>{
    const b=parseObservedPanelCreditBalance("0,99");
    assert.equal(b?.wholeCycles,0);
    assert.equal(b?.fraction,0.99);
    assert.equal(parseObservedPanelCreditBalance("0")?.wholeCycles,0);
  });
  test("impede arredondamento para cima e entradas inválidas",()=>{
    for(const [raw,whole] of ([["4,99",4],["1,01",1],["1",1],["1000000",1000000],["0,01",0]] as Array<[string,number]>)){
      assert.equal(parseObservedPanelCreditBalance(raw)?.wholeCycles,whole);
    }
    for(const raw of ["-1","4,141","4.1.4","","NaN","Infinity","1e2","1000000,01","4abc"]){
      assert.equal(parseObservedPanelCreditBalance(raw),null,raw);
    }
    assert.equal(parsePanelCreditObservationNote("compra: 4,14"),null);
  });
  test("o histórico matemático é o mesmo após a conferência",()=>{
    const current=[initial,entry("renewal",-14,"2026-10-14T10:00:00Z")];
    const target=parseObservedPanelCreditBalance("4,14")!;
    const delta=creditCorrection(current,target.wholeCycles);
    assert.equal(delta,4);
    const next=[...current,entry("adjustment",delta,"2026-12-04T14:40:00Z")];
    assert.equal(creditBalance(next),4);
    assert.equal(creditBalance([...next,entry("renewal",-1,"2026-12-04T14:45:00Z")]),3);
    assert.equal(creditCorrection(next,4),0);
    // Database CHECK rejects zero-quantity adjustment records; the UI skips them.

  });
});
