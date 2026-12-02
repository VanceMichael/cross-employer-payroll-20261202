/**
 * 银行批次台账：批次认领、具体员工到账、撤回回报是彼此独立的事实（contracts/wire.md）。
 * 同一 transfer 的 SENT/ACCEPTED/PAID/REFUSED/REVERSED 状态事件按时间合并为状态史，
 * 但每个事件都保留；批次级认领单独记录，不与个人到账混同。
 */
import type { BankFact, BankStatus } from './model.ts';

export interface TransferHistoryEvent {
  at: string;
  status: BankStatus;
  amountMinor: number;
  memo?: string;
  reason?: string;
}

export interface BankTransferState {
  transfer: string;
  batch: string;
  employer: string;
  worker: string;
  earning: string;
  amountMinor: number;
  status: BankStatus;
  caseId?: string;
  history: TransferHistoryEvent[];
}

export interface BatchClaim {
  batch: string;
  employer: string;
  at: string;
  claimBy?: string;
  transfers: string[];
}

export interface BankLedger {
  facts: BankFact[];
  transfers: Map<string, BankTransferState>;
  batchClaims: Map<string, BatchClaim>;
  /** 撤回回报（REVERSAL 事件）。 */
  reversals: BankFact[];
}

function eventTime(f: BankFact): number {
  return Date.parse(f.at) || 0;
}

export function buildBankLedger(facts: readonly BankFact[]): BankLedger {
  const transfers = new Map<string, BankTransferState>();
  const batchClaims = new Map<string, BatchClaim>();
  const reversals: BankFact[] = [];

  const sorted = [...facts].sort((a, b) => eventTime(a) - eventTime(b));
  for (const f of sorted) {
    if (f.kind === 'BATCH_CLAIM') {
      const existing = batchClaims.get(f.batch);
      const claim: BatchClaim = {
        batch: f.batch,
        employer: f.employer,
        at: f.at,
        claimBy: f.claimBy,
        transfers: existing?.transfers ?? [],
      };
      batchClaims.set(f.batch, claim);
      continue;
    }
    if (f.status === 'REVERSED' || f.kind === 'REVERSAL') reversals.push(f);

    const key = f.refTransfer && f.refTransfer !== f.transfer ? f.refTransfer : f.transfer;
    let state = transfers.get(key);
    if (!state) {
      state = {
        transfer: key,
        batch: f.batch,
        employer: f.employer,
        worker: f.worker,
        earning: f.earning,
        amountMinor: f.amountMinor,
        status: f.status,
        caseId: f.caseId,
        history: [],
      };
      transfers.set(key, state);
    }
    state.history.push({
      at: f.at,
      status: f.status,
      amountMinor: f.amountMinor,
      memo: f.memo,
      reason: f.reason,
    });
    // 最新事件（已按时间排序）覆盖快照；金额以最近事件为准。
    state.status = f.status;
    state.amountMinor = f.amountMinor || state.amountMinor;
    if (f.caseId) state.caseId = f.caseId;
    if (f.employer) state.employer = f.employer;
    if (f.earning) state.earning = f.earning;
    if (f.worker) state.worker = f.worker;
  }

  // 把 transfer 归入其批次认领。
  for (const t of transfers.values()) {
    const claim = batchClaims.get(t.batch);
    if (claim && !claim.transfers.includes(t.transfer)) claim.transfers.push(t.transfer);
  }
  return { facts: [...facts], transfers, batchClaims, reversals };
}

export function transfersForEarning(ledger: BankLedger, earningId: string): BankTransferState[] {
  return [...ledger.transfers.values()].filter((t) => t.earning === earningId);
}

/** 已实际到账（PAID 且未撤回）的净款合计。 */
export function verifiedPaidMinor(ledger: BankLedger, earningId: string): number {
  return transfersForEarning(ledger, earningId)
    .filter((t) => t.status === 'PAID')
    .reduce((sum, t) => sum + t.amountMinor, 0);
}

/** 在途指令金额（SENT/ACCEPTED，尚未 PAID/终态）。 */
export function inFlightMinor(ledger: BankLedger, earningId: string): number {
  return transfersForEarning(ledger, earningId)
    .filter((t) => t.status === 'SENT' || t.status === 'ACCEPTED')
    .reduce((sum, t) => sum + t.amountMinor, 0);
}

/** 未查明的实发：PAID 但挂着调查案件号。 */
export function unresolvedPaidTransfers(ledger: BankLedger): BankTransferState[] {
  return [...ledger.transfers.values()].filter((t) => t.status === 'PAID' && t.caseId);
}

export interface SecondPaymentDecision {
  earningId: string;
  requestTransfer: string;
  requestedByEmployer: string;
  attributedEmployer: string;
  attributedRegion: string;
  grossMinor: number;
  computedNetMinor: number;
  verifiedPaidMinor: number;
  inFlightMinor: number;
  unknownPaidMinor: number;
  /** 可供第二笔使用的支出范围（当前核算净款 - 已核实到账），下限 0。 */
  spendableNetMinor: number;
  blocked: boolean;
  reasons: string[];
  missingEvidence: string[];
}

/**
 * 第二笔（表面相同）补发的支出范围闸门：
 * 必须先把旧主体未查明实发回到原收入/用工主体/银行批次，
 * 并核对请求主体是否就是该收入的归属主体。
 */
export function evaluateSecondPayment(args: {
  ledger: BankLedger;
  earningId: string;
  requestTransferId: string;
  requestedByEmployer: string;
  attributedEmployer: string;
  attributedRegion: string;
  grossMinor: number;
  computedNetMinor: number;
  /** 已查明结论的旧实发案件号集合。 */
  resolvedCaseIds?: ReadonlySet<string>;
}): SecondPaymentDecision {
  const { ledger, earningId, requestTransferId, requestedByEmployer, attributedEmployer, attributedRegion, grossMinor, computedNetMinor } = args;
  const resolved = args.resolvedCaseIds ?? new Set<string>();
  const all = transfersForEarning(ledger, earningId);
  const paid = all.filter((t) => t.status === 'PAID');
  const verified = paid.filter((t) => !t.caseId || resolved.has(t.caseId));
  const unknown = paid.filter((t) => t.caseId && !resolved.has(t.caseId));
  const verifiedPaid = verified.reduce((a, t) => a + t.amountMinor, 0);
  const unknownPaid = unknown.reduce((a, t) => a + t.amountMinor, 0);
  const inFlight = all
    .filter((t) => (t.status === 'SENT' || t.status === 'ACCEPTED') && t.transfer !== requestTransferId)
    .reduce((a, t) => a + t.amountMinor, 0);

  const reasons: string[] = [];
  const missingEvidence: string[] = [];
  if (unknown.length > 0) {
    reasons.push(`旧主体存在 ${unknown.length} 笔未查明实发（${unknown.map((t) => `${t.transfer}/${t.batch}`).join('、')}），须先回到原收入、用工主体和银行批次`);
    missingEvidence.push('旧主体银行批次的用途认领与调查结论（InvestigationResolution）');
  }
  if (requestedByEmployer !== attributedEmployer) {
    reasons.push(`请求主体 ${requestedByEmployer} 与收入归属主体 ${attributedEmployer}（${attributedRegion}）不一致；人事档案变更不改变已发生收入的归属`);
    missingEvidence.push(`跨主体支付必须有有效交接声明或更正归属凭据；当前收入 ${earningId} 仍归属 ${attributedEmployer}`);
  }
  const spendable = Math.max(0, computedNetMinor - verifiedPaid);
  if (verifiedPaid + inFlight >= computedNetMinor && unknown.length === 0) {
    reasons.push(`已核实到账 ${verifiedPaid} + 在途 ${inFlight} 已覆盖该次应发净款 ${computedNetMinor}，无第二笔支出范围`);
  }
  return {
    earningId,
    requestTransfer: requestTransferId,
    requestedByEmployer,
    attributedEmployer,
    attributedRegion,
    grossMinor,
    computedNetMinor,
    verifiedPaidMinor: verifiedPaid,
    inFlightMinor: inFlight,
    unknownPaidMinor: unknownPaid,
    spendableNetMinor: spendable,
    blocked: reasons.length > 0,
    reasons,
    missingEvidence,
  };
}
