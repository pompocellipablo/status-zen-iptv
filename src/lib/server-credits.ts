export type CreditMovement = {
  id: string;
  server: string;
  kind: string;
  quantity: number;
  created_at: string;
};

// An initial entry is a snapshot of stock when it was recorded, not a purchase.
// Use registration time: older renewals (even on the same day) are already
// reflected in that snapshot. occurred_on remains the historical business date.
export function creditBalance(entries: readonly CreditMovement[]): number {
  const initial = entries.find((entry) => entry.kind === "initial");
  if (!initial) return 0;
  const startedAt = new Date(initial.created_at).getTime();
  return entries.reduce((balance, entry) =>
    entry.kind !== "initial" && new Date(entry.created_at).getTime() > startedAt
      ? balance + entry.quantity
      : balance, initial.quantity);
}

// The form accepts an absolute stock count; the ledger stores only its delta.
export function creditCorrection(entries: readonly CreditMovement[], target: number): number {
  if (!Number.isSafeInteger(target) || target < 0 || target > 1000000) {
    throw new Error("Informe um saldo inteiro entre 0 e 1000000.");
  }
  if (!entries.some((entry) => entry.kind === "initial")) {
    throw new Error("Informe o saldo inicial deste servidor primeiro.");
  }
  return target - creditBalance(entries);
}

/** A supplier may show fractional credits (e.g. 4,14). The existing
 * provider renewal and local ledger consume only whole technical cycles.
 * Never round up provider credit balances or write decimal quantities to the
 * integer ledger; keep the exact observed balance in the audit note.
 *
 * This parses a balance MANUALLY read from the supplier; it is not a live
 * balance API response and must never be represented as real-time sync.
 */
export type ObservedPanelCreditBalance = {
  exact: number;
  wholeCycles: number;
  fraction: number;
};

export function parseObservedPanelCreditBalance(input:string):ObservedPanelCreditBalance|null {
  const raw=input.trim().replace(/\s/g,"");
  const grouped=/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(raw);
  if(!grouped&&!/^\d{1,7}(?:[.,]\d{1,2})?$/.test(raw))return null;
  const value=Number((grouped?raw.replace(/\./g,""):raw).replace(",","."));
  if(!Number.isFinite(value)||value<0||value>1000000)return null;
  const hundredths=Math.round(value*100);
  const wholeCycles=Math.floor(hundredths/100);
  return {exact:hundredths/100,wholeCycles,fraction:(hundredths%100)/100};
}

export function formatObservedPanelCreditBalance(value:number):string {
  return value.toLocaleString("pt-BR",{minimumFractionDigits:2,maximumFractionDigits:2});
}

const PANEL_CREDIT_OBSERVATION_PREFIX="Conferência manual do painel: ";

export function panelCreditObservationNote(
  balance:ObservedPanelCreditBalance,
  previousWholeCycles:number,
  description?:string,
):string {
  return PANEL_CREDIT_OBSERVATION_PREFIX
    +formatObservedPanelCreditBalance(balance.exact)
    +" créditos (contabilizados "+balance.wholeCycles+" ciclos inteiros; anterior "
    +previousWholeCycles+"; fração "+formatObservedPanelCreditBalance(balance.fraction)
    +" preservada no fornecedor)"
    +(description?" · "+description:"");
}

export function parsePanelCreditObservationNote(note:string|null|undefined):number|null {
  if(!note?.startsWith(PANEL_CREDIT_OBSERVATION_PREFIX))return null;
  const tail=note.slice(PANEL_CREDIT_OBSERVATION_PREFIX.length);
  const match=/^([\d.,]+) créditos/.exec(tail);
  return match?.[1]?parseObservedPanelCreditBalance(match[1])?.exact??null:null;
}
