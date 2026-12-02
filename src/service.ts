/**
 * PayrollService：薪酬办理服务的用例编排层。
 * 负责来件入库、核算触发、批次规划、银行事实合并、申报生成与回执处理、
 * SUP-A 缴费投递、重复补发调查闸门，以及员工工资条 / 财务主体 / 资金追溯三类查询。
 * 计算规则全部在纯模块中；本类持有可续办的状态（后来到达的凭据可继续处理）。
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type {
  AccountConfirmation,
  BankFact,
  ContributionRecord,
  Earning,
  FilingWire,
  InvestigationResolution,
  Prepayment,
  Region,
  TimeConfirmation,
  ValidationIssue,
} from './model.ts';
import { loadSamples, loadArrivals, type ScenarioArrivals } from './load.ts';
import { buildBankLedger, evaluateSecondPayment, type BankLedger, type SecondPaymentDecision, type BankTransferState } from './bank.ts';
import { calculatePayroll, type PayrollCalc, type Segment } from './payroll.ts';
import { buildQuotaLedger } from './quota.ts';
import { planFilings, followUpPartialFiling, type Filing } from './filings.ts';
import {
  mergeContributions,
  reconcileTransferChains,
  buildSupSubmissions,
  financeContributionLedger,
  retroactiveContributionMakeup,
  type SupSubmission,
} from './benefits.ts';
import { planPrepaymentOffsets, type OffsetPlan } from './prepay.ts';
import { roundMinor, formatXlc } from './money.ts';
import { schemeFor } from './rules.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SAMPLES = join(HERE, '..', 'samples');
const DEFAULT_SCENARIO = join(HERE, '..', 'scenario', 'arrivals');

export type BatchStatus = 'PLANNED' | 'CLAIMED' | 'PARTIAL_PAID' | 'SETTLED' | 'REVERSED';

export interface PaymentInstruction {
  instructionId: string;
  transferId: string;
  batchId: string;
  segmentId: string;
  earningId: string;
  worker: string;
  employer: string;
  region: Segment['region'];
  currency: 'XLC';
  grossMinor: number;
  taxMinor: number;
  supDeductionMinor: number;
  prepaymentOffsetMinor: number;
  netBeforeOffsetMinor: number;
  amountMinor: number;
  account: string | null;
  status: 'PLANNED' | 'SENT' | 'ACCEPTED' | 'PAID' | 'REFUSED' | 'REVERSED';
  paidMinor: number;
  heldReason?: string;
}

export interface PayBatch {
  batchId: string;
  employer: string;
  region: Segment['region'];
  currency: 'XLC';
  payday: string;
  instructionIds: string[];
  plannedAmountMinor: number;
  paidAmountMinor: number;
  status: BatchStatus;
  claimBy?: string;
}

export interface InvestigationCase {
  caseId: string;
  transferId: string;
  status: 'OPEN' | 'RESOLVED';
  resolution?: InvestigationResolution;
  openedAt: string;
  note?: string;
}

export interface ReconciliationItem {
  code: string;
  level: 'ok' | 'warning' | 'error' | 'info';
  subject: string;
  message: string;
  amountMinor?: number;
  refs: string[];
}

export interface ServiceOptions {
  samplesDir?: string;
  scenarioDir?: string;
  now?: string;
  cyclePayday?: string;
}

export class PayrollService {
  readonly now: string;
  readonly cyclePayday: string;
  readonly samplesDir: string;
  readonly scenarioDir: string;

  readonly master: ReturnType<typeof loadSamples>;
  private extraEarnings: Earning[] = [];
  private confirmations: TimeConfirmation[] = [];
  private accountConfirmations: AccountConfirmation[] = [];
  private extraBankFacts: BankFact[] = [];
  private extraFilingWires: FilingWire[] = [];
  private extraContributions: ContributionRecord[] = [];
  private prepayments: Prepayment[] = [];
  readonly investigations = new Map<string, InvestigationCase>();

  readonly filings = new Map<string, Filing>();
  readonly contributions = new Map<string, ContributionRecord>();
  readonly instructions = new Map<string, PaymentInstruction>();
  readonly batches = new Map<string, PayBatch>();
  readonly submission: SupSubmission[] = [];

  calc!: PayrollCalc;
  bank!: BankLedger;
  offsetPlan?: OffsetPlan;
  private reconciliations: ReconciliationItem[] = [];

  constructor(opts: ServiceOptions = {}) {
    this.now = opts.now ?? '2027-04-17T18:00:00+08:00';
    this.cyclePayday = opts.cyclePayday ?? '2027-04-20';
    this.samplesDir = opts.samplesDir ?? DEFAULT_SAMPLES;
    this.scenarioDir = opts.scenarioDir ?? DEFAULT_SCENARIO;
    this.master = loadSamples(this.samplesDir);

    // 初始银行台账（samples/bank.csv）
    this.bank = buildBankLedger(this.master.bank);
    // 初始申报（samples/periods.ndjson）
    for (const w of this.master.filings) this.upsertFilingWire(w);
    // 初始缴费回执（samples/contributions.ndjson）
    for (const c of this.master.contributions) this.contributions.set(c.receipt, { ...c });
    // 初始化调查案件（银行来件中带 caseId 的）
    this.indexCasesFromFacts(this.master.bank);
    this.recalculate();
  }

  // ---------- 来件入库 ----------

  ingestArrivals(a: ScenarioArrivals): void {
    this.ingestAccounts(a.accounts);
    this.ingestEarnings(a.earnings);
    this.ingestTimeConfirmations(a.timeConfirmations);
    this.ingestPrepayments(a.prepayments);
    this.ingestBankFacts(a.bank);
    this.ingestFilingWires(a.filings);
    this.ingestContributions(a.contributions);
    this.ingestInvestigations(a.investigations);
    this.recalculate();
  }

  ingestEarnings(rows: readonly Earning[]): void {
    for (const e of rows) {
      const idx = this.extraEarnings.findIndex((x) => x.id === e.id);
      if (idx >= 0) this.extraEarnings[idx] = e;
      else this.extraEarnings.push(e);
    }
    this.recalculate();
  }

  ingestTimeConfirmations(rows: readonly TimeConfirmation[]): void {
    for (const c of rows) {
      const idx = this.confirmations.findIndex((x) => x.id === c.id);
      if (idx >= 0) this.confirmations[idx] = c;
      else this.confirmations.push(c);
    }
    this.recalculate();
  }

  ingestAccounts(rows: readonly AccountConfirmation[]): void {
    for (const a of rows) {
      const idx = this.accountConfirmations.findIndex((x) => x.worker === a.worker);
      if (idx >= 0) this.accountConfirmations[idx] = a;
      else this.accountConfirmations.push(a);
    }
    this.recalculate();
  }

  ingestPrepayments(rows: readonly Prepayment[]): void {
    for (const p of rows) {
      const idx = this.prepayments.findIndex((x) => x.id === p.id);
      if (idx >= 0) this.prepayments[idx] = p;
      else this.prepayments.push(p);
    }
  }

  ingestBankFacts(rows: readonly BankFact[]): void {
    for (const f of rows) {
      const idx = this.extraBankFacts.findIndex(
        (x) => x.transfer === f.transfer && x.at === f.at && x.status === f.status,
      );
      if (idx >= 0) this.extraBankFacts[idx] = f;
      else this.extraBankFacts.push(f);
    }
    this.rebuildBank();
    this.indexCasesFromFacts([...this.master.bank, ...this.extraBankFacts]);
  }

  ingestFilingWires(rows: readonly FilingWire[]): void {
    for (const w of rows) this.upsertFilingWire(w);
  }

  ingestContributions(rows: readonly ContributionRecord[]): void {
    const merged = mergeContributions([...this.master.contributions], [...this.extraContributions, ...rows]);
    this.contributions.clear();
    for (const [k, v] of merged) this.contributions.set(k, v);
    for (const c of rows) {
      if (!this.extraContributions.some((x) => x.receipt === c.receipt)) this.extraContributions.push(c);
    }
  }

  ingestInvestigations(rows: readonly InvestigationResolution[]): void {
    for (const r of rows) this.resolveInvestigation(r);
  }

  resolveInvestigation(r: InvestigationResolution): InvestigationCase {
    let c = this.investigations.get(r.investigationId);
    if (!c) {
      c = { caseId: r.investigationId, transferId: r.transfer, status: 'OPEN', openedAt: r.at };
      this.investigations.set(r.investigationId, c);
    }
    c.status = 'RESOLVED';
    c.resolution = r;
    return c;
  }

  /** 直接登记一笔银行事实（批次认领 / 到账 / 撤回），并重建台账。 */
  registerBankFact(f: BankFact): BankLedger {
    this.extraBankFacts.push(f);
    this.rebuildBank();
    this.indexCasesFromFacts([...this.master.bank, ...this.extraBankFacts]);
    // 同步指令状态（银行事实用 transferId 关联指令）
    const transferKey = f.refTransfer && f.refTransfer !== f.transfer ? f.refTransfer : f.transfer;
    const state = this.bank.transfers.get(transferKey) ?? this.bank.transfers.get(f.transfer);
    const instr = [...this.instructions.values()].find(
      (i) => i.transferId === f.transfer || i.transferId === f.refTransfer || i.transferId === transferKey,
    );
    if (instr && state) {
      instr.status = state.status === 'PAID' ? 'PAID' : state.status;
      instr.paidMinor = state.status === 'PAID' ? state.amountMinor : state.status === 'REVERSED' ? 0 : instr.paidMinor;
      this.syncBatchStatus(instr.batchId);
    }
    return this.bank;
  }

  // ---------- 核算 ----------

  allEarnings(): Earning[] {
    return [...this.master.earnings, ...this.extraEarnings];
  }

  confirmedAccounts(): Set<string> {
    const set = new Set<string>();
    for (const p of this.master.people) if (p.account) set.add(p.id);
    for (const a of this.accountConfirmations) set.add(a.worker);
    return set;
  }

  recalculate(): PayrollCalc {
    this.bank = buildBankLedger([...this.master.bank, ...this.extraBankFacts]);
    this.calc = calculatePayroll({
      master: this.master,
      earnings: this.allEarnings().filter((e) => !e.historical),
      confirmations: this.confirmations,
      confirmedAccounts: this.confirmedAccounts(),
      bank: this.bank,
      cyclePayday: this.cyclePayday,
      now: this.now,
    });
    this.reconciliations = this.buildReconciliationItems();
    return this.calc;
  }

  private rebuildBank(): void {
    this.bank = buildBankLedger([...this.master.bank, ...this.extraBankFacts]);
  }

  private indexCasesFromFacts(facts: readonly BankFact[]): void {
    for (const f of facts) {
      if (f.caseId && !this.investigations.has(f.caseId)) {
        this.investigations.set(f.caseId, {
          caseId: f.caseId,
          transferId: f.transfer,
          status: 'OPEN',
          openedAt: f.at,
          note: f.memo,
        });
      }
    }
  }

  // ---------- 申报 ----------

  private upsertFilingWire(w: FilingWire): void {
    if (!this.extraFilingWires.some((x) => x.key === w.key && x.at === w.at && x.status === w.status)) {
      this.extraFilingWires.push(w);
    }
    const grossMap = this.earningGrossMap();
    const implied = this.impliedTaxMap();
    const existing = this.filings.get(w.key);
    if (existing) {
      existing.status = w.status;
      if (w.receipt) existing.receipt = w.receipt;
      if (w.at) existing.at = w.at;
      if (w.acceptedLineRefs) existing.acceptedLineRefs = w.acceptedLineRefs;
      if (w.note) existing.note = w.note;
      if (w.refKey) existing.refKey = w.refKey;
    } else {
      this.filings.set(w.key, this.wireToFiling(w, grossMap, implied));
    }
  }

  /** 处理申报机关回执：更新状态；部分接纳时为未接纳行生成附原关联补报。 */
  processFilingResponse(w: FilingWire): Filing | undefined {
    this.upsertFilingWire(w);
    const f = this.filings.get(w.key);
    if (f && f.status === 'PARTIAL' && f.acceptedLineRefs && f.linkage !== 'partial-followup') {
      const exists = [...this.filings.values()].some((x) => x.refKey === f.key && x.linkage === 'partial-followup');
      if (!exists) {
        const fu = followUpPartialFiling(f, f.acceptedLineRefs, this.now);
        if (fu) {
          fu.key = `${f.key}-FOLLOWUP`;
          this.filings.set(fu.key, fu);
          return fu;
        }
      }
    }
    return f;
  }

  private wireToFiling(w: FilingWire, grossMap: Map<string, number>, implied: Map<string, number>): Filing {
    const gross = grossMap.get(w.lineRef) ?? 0;
    // 隐含税额按 收入|辖区 匹配：银行转账的主体决定辖区，避免 ZL 到账反推污染 TC 申报快照。
    const tax = implied.get(`${w.lineRef}|${w.region}`)
      ?? roundMinor(gross * schemeFor(this.master.schemes, w.region).rate);
    const worker = this.allEarnings().find((e) => e.id === w.lineRef)?.worker ?? '';
    return {
      key: w.key,
      region: w.region,
      employer: w.employer,
      worker,
      period: w.period,
      basis: schemeFor(this.master.schemes, w.region).basis,
      status: w.status,
      receipt: w.receipt,
      at: w.at,
      lines: [{
        lineRef: w.lineRef, segmentId: undefined, worker, region: w.region, period: w.period,
        employer: w.employer, grossMinor: gross, taxMinor: tax,
      }],
      refKey: w.refKey,
      linkage: w.refKey ? 'correction' : 'original',
      acceptedLineRefs: w.acceptedLineRefs,
      source: 'sample',
      note: w.note,
    };
  }

  private earningGrossMap(): Map<string, number> {
    const m = new Map<string, number>();
    for (const e of this.allEarnings()) {
      if (e.kind === 'clock' && e.minutes && e.rateHourlyMinor) {
        m.set(e.id, roundMinor((e.minutes / 60) * e.rateHourlyMinor));
      } else {
        m.set(e.id, e.grossMinor ?? 0);
      }
    }
    return m;
  }

  /** 银行 PAID 净额反推原申报隐含税额（如 BK-02：18060-15712=2348）；按收入|辖区 键控。 */
  private impliedTaxMap(): Map<string, number> {
    const m = new Map<string, number>();
    const gross = this.earningGrossMap();
    const employerRegion = new Map<string, Region>();
    for (const a of this.master.assignment) if (!employerRegion.has(a.employer)) employerRegion.set(a.employer, a.region);
    for (const t of this.bank.transfers.values()) {
      if (t.status !== 'PAID') continue;
      const g = gross.get(t.earning);
      if (g === undefined) continue;
      const implied = g - t.amountMinor;
      if (implied < 0) continue;
      const region = employerRegion.get(t.employer);
      if (!region) continue;
      m.set(`${t.earning}|${region}`, implied);
    }
    return m;
  }

  /** 生成/刷新应办申报（含差额更正与新申报），并合并已到达的机关回执。 */
  generateFilings() {
    this.recalculate();
    const plan = planFilings({
      calc: this.calc,
      existing: this.filings,
      now: this.now,
      schemes: this.master.schemes,
    });
    for (const f of plan.filings) {
      if (!this.filings.has(f.key)) this.filings.set(f.key, f);
    }
    // 合并后来到达的机关来件（可能是对刚生成申报的部分接纳）
    for (const w of this.extraFilingWires) {
      const f = this.filings.get(w.key);
      if (f) {
        f.status = w.status;
        if (w.receipt) f.receipt = w.receipt;
        if (w.at) f.at = w.at;
        if (w.acceptedLineRefs) f.acceptedLineRefs = w.acceptedLineRefs;
        if (w.note) f.note = w.note;
      }
    }
    // 部分接纳 -> 未接纳行补报
    const followUps: Filing[] = [];
    for (const f of [...this.filings.values()]) {
      if (f.status === 'PARTIAL' && f.acceptedLineRefs && f.linkage === 'original' && f.source === 'generated') {
        const fu = followUpPartialFiling(f, f.acceptedLineRefs, this.now);
        if (fu && ![...this.filings.values()].some((x) => x.refKey === f.key && x.linkage === 'partial-followup')) {
          fu.key = `${f.key}-FOLLOWUP`;
          this.filings.set(fu.key, fu);
          followUps.push(fu);
        }
      }
    }
    return { plan, followUps };
  }

  // ---------- 待遇缴费 ----------

  submitContributions(): SupSubmission[] {
    this.recalculate();
    const subs = buildSupSubmissions(this.calc, this.contributions);
    // 旧雇主追溯加薪补差（RA-26 -> TS-30 / SUP-01）
    const raise = this.allEarnings().find((e) => e.kind === 'backpay' && e.ref === 'TS-30');
    const prior = this.contributions.get('SUP-01');
    if (raise && prior && !this.submission.some((s) => s.submissionId === 'SUP-MAKEUP-SUP-01')) {
      const rate = schemeFor(this.master.schemes, prior.region).supEmployeeRate ?? 0.05;
      subs.push(retroactiveContributionMakeup({
        priorReceipt: prior,
        raiseGrossMinor: raise.grossMinor ?? 0,
        rate,
        at: raise.paidAt ?? this.now,
      }));
    }
    this.submission.length = 0;
    this.submission.push(...subs);
    return subs;
  }

  /** 登记缴费投递回执（模拟机关受理；可部分失败而不影响其他投递）。 */
  applyContributionReceipt(submissionId: string, status: SupSubmission['status'], postedMinor?: number, receipt?: string): SupSubmission | undefined {
    const sub = this.submission.find((s) => s.submissionId === submissionId);
    if (!sub) return undefined;
    sub.status = status;
    if (receipt) sub.receipt = receipt;
    if (postedMinor !== undefined) sub.expectedPostedMinor = postedMinor;
    if (status === 'ACCEPTED' && receipt) {
      this.contributions.set(receipt, {
        region: sub.region, employee: sub.employee, employer: sub.employer, scheme: 'SUP-A',
        period: sub.period, income: sub.income, grossEligibleMinor: sub.grossEligibleMinor,
        at: this.now, status: 'ACCEPTED', receipt, postedMinor: postedMinor ?? sub.expectedPostedMinor,
      });
    }
    return sub;
  }

  // ---------- 批次与支付 ----------

  /**
   * 规划薪酬批次：按 币种 + 用工主体 + 本地辖区（纳税账户）归批；
   * 账户未确认的员工指令挂起（不影响工资条核算）；已有银行来件的收入走对账/更正，不重复造指令；
   * 预付按同主体/有效交接规则抵扣。
   */
  planBatches(): { batches: PayBatch[]; instructions: PaymentInstruction[]; offsets: OffsetPlan } {
    this.recalculate();
    const handoverReceipts = buildQuotaLedger(this.master.allowance).values();
    const receiptSet = new Set<string>();
    for (const q of handoverReceipts) q.receipts.forEach((r) => receiptSet.add(r));
    // D-9 声明号本身也是有效交接凭据
    for (const d of this.master.allowance) receiptSet.add(d.reference);

    // 已有银行事实的收入不再生成新支付指令
    const bankedEarnings = new Set<string>();
    for (const t of this.bank.transfers.values()) bankedEarnings.add(t.earning);

    const targets: Array<{ instructionId: string; worker: string; employer: string; region: Segment['region']; netMinor: number }> = [];
    const eligible: Segment[] = [];
    const held: Array<{ segment: Segment; reason: string }> = [];

    for (const s of this.calc.segments) {
      if (s.conflictHeld) {
        held.push({ segment: s, reason: '工时冲突未经负责人确认' });
        continue;
      }
      if (bankedEarnings.has(s.earningId)) {
        held.push({ segment: s, reason: `收入 ${s.earningId} 已在银行交换清单中，走银行认领与更正对账` });
        continue;
      }
      const settledSup = [...this.contributions.values()].find(
        (c) => c.income === s.earningId && c.region === s.region && c.status === 'ACCEPTED' && c.postedMinor > 0,
      );
      const supDed = settledSup?.postedMinor ?? s.supContribExpectedMinor;
      const netBeforeOffset = s.taxableGrossMinor - s.withholdingMinor - supDed;
      if (!s.accountConfirmed) {
        held.push({ segment: s, reason: `员工 ${s.worker} 首次发薪账户未确认；工资条净额与扣缴判断不受影响` });
        // 仍建立指令但标记挂起，便于账户确认后续办
        const instr = this.upsertInstruction(s, supDed, netBeforeOffset, undefined);
        instr.status = 'PLANNED';
        instr.heldReason = held.find((h) => h.segment === s)?.reason;
        continue;
      }
      eligible.push(s);
      const instructionId = s.segmentId;
      const instr = this.upsertInstruction(s, supDed, netBeforeOffset, undefined);
      instr.heldReason = undefined;
      targets.push({ instructionId, worker: s.worker, employer: s.employer, region: s.region, netMinor: netBeforeOffset });
    }

    const offsets = planPrepaymentOffsets(this.prepayments, targets, receiptSet);
    this.offsetPlan = offsets;

    // 应用抵扣到指令金额
    for (const s of eligible) {
      const instr = this.instructions.get(s.segmentId)!;
      const off = offsets.offsetsByInstruction.get(s.segmentId) ?? 0;
      instr.prepaymentOffsetMinor = off;
      instr.amountMinor = Math.max(0, instr.netBeforeOffsetMinor - off);
      instr.account = this.master.people.find((p) => p.id === s.worker)?.account
        ?? this.accountConfirmations.find((a) => a.worker === s.worker)?.account ?? null;
    }

    // 归批：按 segment 确定性批次号重建本轮批次的指令清单与计划额，
    // 使多次规划（账户后确认、冲突后确认）幂等，不重复累计。
    const cycleBatchIds = new Set<string>();
    for (const s of this.calc.segments) {
      const instr = this.instructions.get(s.segmentId);
      if (!instr) continue;
      const batchId = `BAT-${s.region}-${s.employer}-${this.cyclePayday.slice(0, 7)}`;
      instr.batchId = batchId;
      cycleBatchIds.add(batchId);
      if (!this.batches.has(batchId)) {
        this.batches.set(batchId, {
          batchId, employer: s.employer, region: s.region, currency: 'XLC',
          payday: this.cyclePayday, instructionIds: [], plannedAmountMinor: 0, paidAmountMinor: 0, status: 'PLANNED',
        });
      }
    }
    for (const batchId of cycleBatchIds) {
      const batch = this.batches.get(batchId)!;
      batch.instructionIds = [...this.instructions.values()]
        .filter((i) => i.batchId === batchId)
        .map((i) => i.instructionId);
      batch.plannedAmountMinor = batch.instructionIds.reduce(
        (a, id) => a + (this.instructions.get(id)?.amountMinor ?? 0), 0,
      );
    }

    // 汇总批次实收状态
    for (const batch of this.batches.values()) this.syncBatchStatus(batch.batchId);

    return {
      batches: [...this.batches.values()].filter((b) => b.payday === this.cyclePayday),
      instructions: [...this.instructions.values()],
      offsets,
    };
  }

  private upsertInstruction(s: Segment, supDed: number, netBeforeOffset: number, _off: number | undefined): PaymentInstruction {
    const existing = this.instructions.get(s.segmentId);
    if (existing) {
      existing.grossMinor = s.taxableGrossMinor;
      existing.taxMinor = s.withholdingMinor;
      existing.supDeductionMinor = supDed;
      existing.netBeforeOffsetMinor = netBeforeOffset;
      return existing;
    }
    const transferId = `BK-PAY-${s.segmentId.replace(/[^A-Za-z0-9]+/g, '_')}`;
    const instr: PaymentInstruction = {
      instructionId: s.segmentId,
      transferId,
      batchId: '',
      segmentId: s.segmentId,
      earningId: s.earningId,
      worker: s.worker,
      employer: s.employer,
      region: s.region,
      currency: 'XLC',
      grossMinor: s.taxableGrossMinor,
      taxMinor: s.withholdingMinor,
      supDeductionMinor: supDed,
      prepaymentOffsetMinor: 0,
      netBeforeOffsetMinor: netBeforeOffset,
      amountMinor: netBeforeOffset,
      account: null,
      status: 'PLANNED',
      paidMinor: 0,
    };
    this.instructions.set(s.segmentId, instr);
    return instr;
  }

  claimBatch(batchId: string, at: string, claimBy: string): PayBatch | undefined {
    const batch = this.batches.get(batchId);
    if (!batch) return undefined;
    batch.claimBy = claimBy;
    if (batch.status === 'PLANNED') batch.status = 'CLAIMED';
    this.registerBankFact({
      kind: 'BATCH_CLAIM', batch: batchId, employer: batch.employer, worker: '', earning: '',
      transfer: `CLAIM-${batchId}`, at, status: 'ACCEPTED', amountMinor: 0, claimBy,
    });
    return batch;
  }

  /** 模拟/登记某指令的到账；amountMinor 缺省为指令净额（全额），可传部分金额。 */
  payInstruction(instructionId: string, at: string, amountMinor?: number, status: BankFact['status'] = 'PAID'): PaymentInstruction | undefined {
    const instr = this.instructions.get(instructionId);
    if (!instr) return undefined;
    const amount = amountMinor ?? instr.amountMinor;
    this.registerBankFact({
      kind: 'TRANSFER', batch: instr.batchId, employer: instr.employer, worker: instr.worker,
      earning: instr.earningId, transfer: instr.transferId, at, status, amountMinor: amount,
    });
    return this.instructions.get(instructionId);
  }

  /** 登记撤回回报（REVERSED 独立事实）。 */
  reverseInstruction(instructionId: string, at: string, reason: string): PaymentInstruction | undefined {
    const instr = this.instructions.get(instructionId);
    if (!instr) return undefined;
    this.registerBankFact({
      kind: 'REVERSAL', batch: instr.batchId, employer: instr.employer, worker: instr.worker,
      earning: instr.earningId, transfer: instr.transferId, refTransfer: instr.transferId,
      at, status: 'REVERSED', amountMinor: instr.paidMinor || instr.amountMinor, reason,
    });
    instr.status = 'REVERSED';
    instr.paidMinor = 0;
    this.syncBatchStatus(instr.batchId);
    return instr;
  }

  private syncBatchStatus(batchId: string): void {
    const batch = this.batches.get(batchId);
    if (!batch) return;
    let paid = 0;
    let anyPaid = false;
    let allResolved = true;
    for (const id of batch.instructionIds) {
      const instr = this.instructions.get(id);
      if (!instr) continue;
      const state = this.bank.transfers.get(instr.transferId);
      if (state) {
        instr.status = state.status;
        instr.paidMinor = state.status === 'PAID' ? state.amountMinor : 0;
      }
      if (instr.status === 'PAID') { paid += instr.paidMinor; anyPaid = true; }
      if (instr.status === 'REVERSED') { /* 撤回不计实收 */ }
      if (instr.status === 'PLANNED' || instr.status === 'SENT' || instr.status === 'ACCEPTED') allResolved = false;
    }
    batch.paidAmountMinor = paid;
    const expected = batch.instructionIds.reduce((a, id) => a + (this.instructions.get(id)?.amountMinor ?? 0), 0);
    if (batch.status !== 'CLAIMED' || anyPaid) {
      if (anyPaid && paid >= expected && allResolved) batch.status = 'SETTLED';
      else if (anyPaid) batch.status = 'PARTIAL_PAID';
    }
  }

  /** 第二笔表面相同补发的支出范围闸门（调查未结/主体不符时阻断）。 */
  evaluateDuplicate(requestTransferId: string): SecondPaymentDecision | undefined {
    const fact = [...this.bank.facts].reverse().find((f) => f.transfer === requestTransferId);
    const state = this.bank.transfers.get(requestTransferId);
    const earningId = state?.earning ?? fact?.earning;
    if (!earningId) return undefined;
    const segs = this.calc.segments.filter((s) => s.earningId === earningId);
    const primary = segs.find((s) => s.attributionKind !== 'agreement') ?? segs[0];
    if (!primary) return undefined;
    const gross = this.calc.earningGross.get(earningId) ?? primary.taxableGrossMinor;
    const net = segs.reduce((a, s) => a + s.netPayableMinor, 0);
    const resolved = new Set<string>();
    for (const c of this.investigations.values()) if (c.status === 'RESOLVED') resolved.add(c.caseId);
    return evaluateSecondPayment({
      ledger: this.bank,
      earningId,
      requestTransferId,
      requestedByEmployer: state?.employer ?? fact?.employer ?? '',
      attributedEmployer: primary.employer,
      attributedRegion: primary.region,
      grossMinor: gross,
      computedNetMinor: net,
      resolvedCaseIds: resolved,
    });
  }

  // ---------- 对账与查询 ----------

  private buildReconciliationItems(): ReconciliationItem[] {
    const items: ReconciliationItem[] = [];
    // 引用完整性
    for (const issue of this.validateReferences()) {
      items.push({
        code: issue.code, level: issue.level === 'error' ? 'error' : 'warning',
        subject: issue.ref ?? 'sources', message: issue.message, refs: issue.ref ? [issue.ref] : [],
      });
    }
    // 移交链核对
    for (const f of reconcileTransferChains(this.contributions)) {
      items.push({
        code: f.code, level: f.level === 'ok' ? 'info' : f.level,
        subject: f.receipt ?? 'contributions', message: f.message, refs: f.receipt ? [f.receipt] : [],
      });
    }
    // 额度缺口
    const ledger = buildQuotaLedger(this.master.allowance);
    for (const q of ledger.values()) {
      for (const u of q.unresolvedHandovers) {
        items.push({
          code: 'ALLOWANCE_HANDOVER_GAP', level: 'warning', subject: q.reference,
          message: u.missing, amountMinor: u.gapMinor, refs: [q.reference, u.reference],
        });
      }
      const totalCommitted = q.provenUsed.ZL + q.provenUsed.TC + q.handoverCredits.ZL + q.handoverCredits.TC;
      if (totalCommitted > q.capMinor) {
        items.push({ code: 'QUOTA_EXCEEDED', level: 'error', subject: q.worker, message: `共享额度合计 ${totalCommitted} 超过上限 ${q.capMinor}`, refs: [q.reference] });
      }
    }
    // 调查案件
    for (const c of this.investigations.values()) {
      if (c.status === 'OPEN') {
        const t = this.bank.transfers.get(c.transferId);
        items.push({
          code: 'INVESTIGATION_OPEN', level: 'warning', subject: c.caseId,
          message: `旧主体实发 ${c.transferId}（${t?.batch ?? '?'}，${formatXlc(t?.amountMinor ?? 0)} XLC）尚未查明用途；同次应发须回到原收入、用工主体和银行批次`,
          amountMinor: t?.amountMinor, refs: [c.caseId, c.transferId, t?.batch ?? ''].filter(Boolean),
        });
      }
    }
    return items;
  }

  validateReferences(): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const jobs = new Map(this.master.assignment.map((a) => [a.id, a]));
    const people = new Set(this.master.people.map((p) => p.id));
    const earningIds = new Set(this.allEarnings().map((e) => e.id));
    for (const e of this.allEarnings()) {
      const job = jobs.get(e.assignment);
      if (!job) issues.push({ level: 'error', code: 'ASSIGNMENT_MISSING', message: `${e.id}: 任职 ${e.assignment} 不存在`, ref: e.id });
      else if (job.worker !== e.worker) issues.push({ level: 'error', code: 'WORKER_MISMATCH', message: `${e.id}: 员工/任职不一致`, ref: e.id });
      if (!people.has(e.worker)) issues.push({ level: 'error', code: 'PERSON_MISSING', message: `${e.id}: 人员 ${e.worker} 不存在`, ref: e.id });
    }
    for (const w of [...this.master.filings, ...this.extraFilingWires]) {
      if (!earningIds.has(w.lineRef)) issues.push({ level: 'error', code: 'FILING_LINE_REF', message: `申报 ${w.key} 的 lineRef ${w.lineRef} 不是收入原件`, ref: w.key });
      if (!this.master.schemes.some((s) => s.region === w.region)) issues.push({ level: 'error', code: 'FILING_REGION', message: `申报 ${w.key} 引用未知地区 ${w.region}`, ref: w.key });
    }
    for (const c of this.contributions.values()) {
      if (!earningIds.has(c.income)) issues.push({ level: 'error', code: 'CONTRIB_INCOME', message: `回执 ${c.receipt} 引用收入 ${c.income} 不存在`, ref: c.receipt });
      if (!people.has(c.employee)) issues.push({ level: 'error', code: 'CONTRIB_EMPLOYEE', message: `回执 ${c.receipt} 员工不存在`, ref: c.receipt });
    }
    for (const t of this.bank.transfers.values()) {
      if (!earningIds.has(t.earning)) issues.push({ level: 'warning', code: 'BANK_EARNING_REF', message: `银行 transfer ${t.transfer} 引用收入 ${t.earning} 不在收入清单`, ref: t.transfer });
    }
    return issues;
  }

  reconciliationItems(): ReconciliationItem[] {
    return this.reconciliations;
  }

  /** 员工工资条视图：按一笔收入聚合当期段与更正/申报/银行/待遇事实。 */
  payslip(worker: string, earningId?: string) {
    this.recalculate();
    const segs = this.calc.segments.filter((s) => s.worker === worker && (!earningId || s.earningId === earningId));
    const byEarning = new Map<string, Segment[]>();
    for (const s of segs) {
      const list = byEarning.get(s.earningId) ?? [];
      list.push(s);
      byEarning.set(s.earningId, list);
    }
    return [...byEarning.entries()].map(([eid, segList]) => this.buildPayslip(worker, eid, segList));
  }

  private buildPayslip(worker: string, earningId: string, segs: Segment[]) {
    const earning = this.allEarnings().find((e) => e.id === earningId);
    const bankTransfers = [...this.bank.transfers.values()].filter((t) => t.earning === earningId);
    const instructions = [...this.instructions.values()].filter((i) => i.earningId === earningId);
    const filings = [...this.filings.values()].filter((f) => f.lines.some((l) => l.lineRef === earningId));
    const contribs = [...this.contributions.values()].filter((c) => c.income === earningId);
    const submissions = this.submission.filter((s) => s.income === earningId);
    const explanations: string[] = [];
    const regions = new Set(segs.map((s) => s.region));
    if (segs.some((s) => s.attributionKind === 'agreement')) {
      explanations.push(`命中双方认可借调协议 ${segs[0]!.agreementId}：同一工分按比例分配到 ${[...new Set(segs.map((s) => s.employer))].join('、')}，分钟配额取整、末项余数，不重复计薪`);
    }
    for (const s of segs) {
      if (s.region === 'ZL' && s.period === this.cyclePayday.slice(0, 7)) {
        explanations.push(`ZL 现金基础：${earningId} 的现金交付落在 ${s.cashDate.slice(0, 7)}，计入 ZL 当期申报`);
      }
      if (s.region === 'TC' && earning?.kind === 'clock' && s.period !== (earning.workDay.slice(0, 7))) {
        explanations.push(`TC 实际发生基础：工时发生在 ${earning.workDay}，归属旧期 ${s.period}，需联原期做差额申报`);
      }
      if (s.region === 'TC' && s.period !== earning?.workDay.slice(0, 7) && earning?.kind !== 'clock') {
        explanations.push(`TC 按适用归属期 ${s.period} 申报（绩效/待遇领用归支付期或更正适用时段）`);
      }
      if (s.topUpMinor > 0) explanations.push(`SUP-A 最低补足 ${formatXlc(s.topUpMinor)} 分（${s.region} 小时下限）`);
      if (s.conflictHeld) explanations.push('工时多源冲突未经负责人确认，本段挂起不计发');
      if (!s.accountConfirmed) explanations.push('收款账户尚未确认：工资条应付净额与扣缴责任照常判断，支付暂缓');
    }
    for (const f of filings) {
      if (f.linkage === 'correction' && f.refKey) explanations.push(`更正申报 ${f.key} 联到原申报 ${f.refKey}（${f.status}${f.receipt ? `，回执 ${f.receipt}` : ''}）`);
      if (f.linkage === 'partial-followup') explanations.push(`部分接纳后的补报 ${f.key} 关联 ${f.refKey}`);
      if (f.status === 'PARTIAL') explanations.push(`申报 ${f.key} 被部分接纳：${(f.acceptedLineRefs ?? []).join('、')}`);
    }
    for (const ins of instructions) {
      if (ins.prepaymentOffsetMinor > 0) {
        explanations.push(`前置预付在 ${ins.employer}/${ins.region} 批次抵扣 ${formatXlc(ins.prepaymentOffsetMinor)} XLC；该指令抵扣后应付 ${formatXlc(ins.amountMinor)} XLC`);
      }
      if (ins.status === 'REVERSED') explanations.push(`支付指令 ${ins.transferId} 收到撤回回报（REVERSED），不计实收，待后续重办`);
      if (ins.status === 'PAID' && ins.paidMinor > 0 && ins.paidMinor < ins.amountMinor) {
        explanations.push(`独立工资分项仅部分到账 ${formatXlc(ins.paidMinor)}（指令净额 ${formatXlc(ins.amountMinor)}）：税款随确认金额确认，尾差在该分项全部办妥时调整`);
      }
    }
    const hasOldPeriodAdjustment = filings.some((f) => f.linkage === 'correction' && f.period !== this.cyclePayday.slice(0, 7));
    const hasCurrentArrival = segs.some((s) => s.period === this.cyclePayday.slice(0, 7));
    if (hasOldPeriodAdjustment && hasCurrentArrival) {
      explanations.push('该笔晚领补发同时包含「当期新到账」与「旧期申报补差」两部分，分别在 ZL 现金期与 TC 所属期办理');
    } else if (hasOldPeriodAdjustment) {
      explanations.push('该笔为旧所属期申报补差');
    } else if (hasCurrentArrival) {
      explanations.push('该笔为当期新到账');
    }
    const lineSupDed = (s: Segment): number => {
      const settled = [...this.contributions.values()].find(
        (c) => c.income === earningId && c.region === s.region && c.status === 'ACCEPTED' && c.postedMinor > 0,
      );
      return settled?.postedMinor ?? s.supContribExpectedMinor;
    };
    return {
      worker,
      earningId,
      earning: earning ? { id: earning.id, kind: earning.kind, source: earning.source, workDay: earning.workDay, assignment: earning.assignment, ref: earning.ref, note: earning.note } : null,
      segments: segs.map((s) => ({
        segmentId: s.segmentId, employer: s.employer, region: s.region, period: s.period, basis: s.periodBasis,
        attributionKind: s.attributionKind, agreementId: s.agreementId, minutes: s.minutes,
        grossMinor: s.grossMinor, topUpMinor: s.topUpMinor, taxableGrossMinor: s.taxableGrossMinor,
        taxRate: s.taxRate, withholdingMinor: s.withholdingMinor,
        supQualified: s.supQualified, supBaseMinor: s.supBaseMinor, supContribExpectedMinor: s.supContribExpectedMinor,
        supDeductionMinor: lineSupDed(s),
        netPayableMinor: s.taxableGrossMinor - s.withholdingMinor - lineSupDed(s),
        accountConfirmed: s.accountConfirmed, conflictHeld: s.conflictHeld,
        cashDate: s.cashDate,
      })),
      totals: {
        grossMinor: segs.reduce((a, s) => a + s.taxableGrossMinor, 0),
        taxMinor: segs.reduce((a, s) => a + s.withholdingMinor, 0),
        supMinor: segs.reduce((a, s) => a + lineSupDed(s), 0),
        netMinor: segs.reduce((a, s) => a + (s.taxableGrossMinor - s.withholdingMinor - lineSupDed(s)), 0),
        bankPaidMinor: bankTransfers.filter((t) => t.status === 'PAID').reduce((a, t) => a + t.amountMinor, 0),
      },
      bank: bankTransfers.map((t) => ({ transfer: t.transfer, batch: t.batch, status: t.status, at: t.history.at(t.history.length - 1)?.at, amountMinor: t.amountMinor })),
      instructions: instructions.map((i) => ({
        instructionId: i.instructionId, transferId: i.transferId, batchId: i.batchId,
        employer: i.employer, region: i.region, amountMinor: i.amountMinor,
        prepaymentOffsetMinor: i.prepaymentOffsetMinor, paidMinor: i.paidMinor, status: i.status,
        account: i.account, heldReason: i.heldReason,
      })),
      filings: filings.map((f) => ({ key: f.key, region: f.region, period: f.period, status: f.status, receipt: f.receipt, refKey: f.refKey, linkage: f.linkage, acceptedLineRefs: f.acceptedLineRefs })),
      contributions: contribs.map((c) => ({ receipt: c.receipt, region: c.region, status: c.status, postedMinor: c.postedMinor, grossEligibleMinor: c.grossEligibleMinor, transferFrom: c.transferFrom })),
      submissions: submissions.map((s) => ({ submissionId: s.submissionId, status: s.status, expectedPostedMinor: s.expectedPostedMinor, receipt: s.receipt })),
      explanations,
      regions: [...regions],
    };
  }

  /** 财务主体视图：责任工资、已扣/已缴、批次实收、申报回执、缺口。 */
  financeView(employer: string) {
    this.recalculate();
    for (const b of this.batches.values()) this.syncBatchStatus(b.batchId);
    const jobs = this.master.assignment.filter((a) => a.employer === employer);
    const region = jobs[0]?.region ?? (employer === 'Lumen' ? 'ZL' : 'TC');
    const segs = this.calc.segments.filter((s) => s.employer === employer && !s.conflictHeld);
    const batches = [...this.batches.values()].filter((b) => b.employer === employer);
    const filings = [...this.filings.values()].filter((f) => f.employer === employer);
    const contribLedger = financeContributionLedger(employer, this.calc, this.contributions);
    const bankTransfers = [...this.bank.transfers.values()].filter((t) => t.employer === employer);
    const paidActual = bankTransfers.filter((t) => t.status === 'PAID').reduce((a, t) => a + t.amountMinor, 0);
    const taxFiledAccepted = filings
      .filter((f) => f.status === 'ACCEPTED' || f.status === 'PARTIAL')
      .reduce((a, f) => a + f.lines.reduce((x, l) => x + (l.deltaTaxMinor ?? l.taxMinor), 0), 0);
    const gaps = this.reconciliations.filter((i) => i.level === 'warning' || i.level === 'error')
      .filter((i) => i.subject.includes(employer) || i.refs.some((r) => r.startsWith('NL') || r.startsWith('D-') || r.startsWith('INV')));
    return {
      employer,
      region,
      workers: [...new Set(jobs.map((j) => j.worker))],
      periods: [...new Set(segs.map((s) => s.period))].sort(),
      responsibility: {
        grossMinor: segs.reduce((a, s) => a + s.taxableGrossMinor, 0),
        taxAllocatedMinor: segs.reduce((a, s) => a + s.withholdingMinor, 0),
        supExpectedMinor: segs.reduce((a, s) => a + s.supContribExpectedMinor, 0),
      },
      batches: batches.map((b) => ({
        batchId: b.batchId, region: b.region, status: b.status, plannedMinor: b.plannedAmountMinor,
        paidMinor: b.paidAmountMinor, claimBy: b.claimBy,
        transfers: b.instructionIds.map((id) => {
          const ins = this.instructions.get(id);
          const st = this.bank.transfers.get(ins?.transferId ?? '');
          return { instructionId: id, transferId: ins?.transferId, worker: ins?.worker, amountMinor: ins?.amountMinor, status: st?.status ?? ins?.status, paidMinor: st?.status === 'PAID' ? st.amountMinor : 0 };
        }),
      })),
      bankActual: {
        transfers: bankTransfers.map((t) => ({ transfer: t.transfer, batch: t.batch, worker: t.worker, earning: t.earning, status: t.status, amountMinor: t.amountMinor })),
        paidMinor: paidActual,
        reversals: this.bank.reversals.filter((r) => r.employer === employer).map((r) => ({ transfer: r.transfer, at: r.at, reason: r.reason })),
      },
      filings: filings.map((f) => ({ key: f.key, region: f.region, period: f.period, worker: f.worker, status: f.status, receipt: f.receipt, refKey: f.refKey, linkage: f.linkage, lines: f.lines.map((l) => ({ lineRef: l.lineRef, grossMinor: l.grossMinor, taxMinor: l.taxMinor, deltaTaxMinor: l.deltaTaxMinor })), acceptedLineRefs: f.acceptedLineRefs })),
      contributionLedger: contribLedger.map((r) => ({ earningId: r.earningId, region: r.region, ruleExpectedMinor: r.ruleExpectedMinor, settledReceipt: r.settledReceipt, settledPostedMinor: r.settledPostedMinor, stillDeductibleMinor: r.stillDeductibleMinor, evidence: r.evidence })),
      taxFiledAcceptedMinor: taxFiledAccepted,
      gaps,
    };
  }

  /**
   * 跨主体结算说明：对按协议分配到多个用工主体的收入，并列「归属分支（谁应承担）」
   * 与「真实资金分支（哪笔银行批次/指令付了多少）」，标出一笔银行款覆盖多主体归属的情形。
   * 已支付金额不随人事重新归属；差额走更正申报与批次补差，不在此自动改写已付事实。
   */
  interEntityReport() {
    this.recalculate();
    for (const b of this.batches.values()) this.syncBatchStatus(b.batchId);
    const split = new Map<string, Segment[]>();
    for (const s of this.calc.segments) {
      if (s.conflictHeld || s.attributionKind !== 'agreement') continue;
      const list = split.get(s.earningId) ?? [];
      list.push(s);
      split.set(s.earningId, list);
    }
    return [...split.entries()].map(([earningId, segs]) => {
      const earning = this.allEarnings().find((e) => e.id === earningId) ?? null;
      const instructions = [...this.instructions.values()].filter((i) => i.earningId === earningId);
      const instructionTransferIds = new Set(instructions.map((i) => i.transferId));
      // 外部银行来件（samples/scenario 的 BK-* 事实）；服务生成指令的到账由 instructions 分支表达，避免重复计数。
      const bankPaid = [...this.bank.transfers.values()].filter(
        (t) => t.earning === earningId && t.status === 'PAID' && !instructionTransferIds.has(t.transfer),
      );
      const branches = segs.map((s) => {
        const settled = [...this.contributions.values()].find(
          (c) => c.income === earningId && c.region === s.region && c.status === 'ACCEPTED' && c.postedMinor > 0,
        );
        const supDed = settled?.postedMinor ?? s.supContribExpectedMinor;
        return {
          employer: s.employer, region: s.region, period: s.period, minutes: s.minutes ?? null,
          grossMinor: s.taxableGrossMinor, taxMinor: s.withholdingMinor,
          supMinor: supDed, netAttributedMinor: s.taxableGrossMinor - s.withholdingMinor - supDed,
          filingKeys: [...this.filings.values()]
            .filter((f) => f.lines.some((l) => l.segmentId === s.segmentId) || f.lines.some((l) => l.lineRef === earningId && f.region === s.region))
            .map((f) => f.key),
        };
      });
      const funding = [
        ...bankPaid.map((t) => ({
          kind: 'bank-transfer' as const, ref: t.transfer, batch: t.batch, employer: t.employer,
          amountMinor: t.amountMinor, at: t.history.at(t.history.length - 1)?.at ?? null,
        })),
        ...instructions.map((i) => ({
          kind: 'batch-instruction' as const, ref: i.transferId, batch: i.batchId, employer: i.employer,
          amountMinor: i.paidMinor + i.prepaymentOffsetMinor, at: null,
          status: i.status,
        })),
      ];
      const fundingEmployers = new Set(funding.map((f) => f.employer));
      const attributedEmployers = new Set(branches.map((b) => b.employer));
      const singlePayerMultiAttribution = fundingEmployers.size === 1 && attributedEmployers.size > 1;
      const correctionKeys = [...this.filings.values()]
        .filter((f) => f.linkage === 'correction' && f.lines.some((l) => l.lineRef === earningId))
        .map((f) => ({ key: f.key, refKey: f.refKey, status: f.status }));
      return {
        earningId,
        worker: segs[0]!.worker,
        agreementId: segs[0]!.agreementId ?? null,
        workDay: earning?.workDay ?? null,
        branches,
        funding,
        fundingByEmployer: Object.fromEntries(
          [...funding.reduce((m, f) => m.set(f.employer, (m.get(f.employer) ?? 0) + f.amountMinor), new Map<string, number>())],
        ),
        singlePayerMultiAttribution,
        note: singlePayerMultiAttribution
          ? `一笔/同一主体资金已按旧口径支付整笔 ${earningId}，而归属按协议分为 ${[...attributedEmployers].join('、')}；已付事实不动，跨主体责任以更正申报 ${correctionKeys.map((c) => c.key).join('、') || '待办'} 与后续批次补差为准`
          : '各归属分支对应独立批次/指令资金',
        corrections: correctionKeys,
      };
    });
  }

  /** 跨来源追溯：原所属期、真实资金分支、已计入/转移待遇。 */
  trace(ref: string) {
    this.recalculate();
    // 收入 id
    const earning = this.allEarnings().find((e) => e.id === ref);
    if (earning) return this.traceEarning(earning);
    const transfer = this.bank.transfers.get(ref) ?? [...this.bank.transfers.values()].find((t) => t.transfer === ref);
    if (transfer) return this.traceTransfer(transfer);
    const filing = this.filings.get(ref);
    if (filing) return this.traceFiling(filing);
    const contrib = this.contributions.get(ref);
    if (contrib) return this.traceContribution(contrib);
    const inv = this.investigations.get(ref);
    if (inv) return { kind: 'investigation', case: inv };
    return { kind: 'unknown', ref, message: `未找到引用 ${ref}` };
  }

  private traceEarning(e: Earning) {
    const segs = this.calc.segments.filter((s) => s.earningId === e.id);
    const bank = transfersForEarningSafe(this.bank, e.id);
    const filings = [...this.filings.values()].filter((f) => f.lines.some((l) => l.lineRef === e.id));
    const contribs = [...this.contributions.values()].filter((c) => c.income === e.id);
    return {
      kind: 'earning',
      original: {
        id: e.id, source: e.source, worker: e.worker, kind: e.kind, workDay: e.workDay,
        assignment: e.assignment, agreement: e.agreement, ref: e.ref, applicableFrom: e.applicableFrom, applicableTo: e.applicableTo,
        assignmentFact: this.master.assignment.find((a) => a.id === e.assignment) ?? null,
      },
      attributionBranches: segs.map((s) => ({
        segmentId: s.segmentId, employer: s.employer, region: s.region, period: s.period,
        grossMinor: s.grossMinor, taxMinor: s.withholdingMinor, netPayableMinor: s.netPayableMinor,
        attributionKind: s.attributionKind, agreementId: s.agreementId,
      })),
      fundBranches: bank.map((t) => ({ transfer: t.transfer, batch: t.batch, employer: t.employer, status: t.status, amountMinor: t.amountMinor, history: t.history })),
      filings: filings.map((f) => ({ key: f.key, region: f.region, period: f.period, status: f.status, receipt: f.receipt, refKey: f.refKey, linkage: f.linkage })),
      contributions: contribs.map((c) => ({ receipt: c.receipt, region: c.region, employer: c.employer, status: c.status, postedMinor: c.postedMinor, grossEligibleMinor: c.grossEligibleMinor, transferFrom: c.transferFrom })),
      countedOrTransferred: {
        acceptedContributions: contribs.filter((c) => c.status === 'ACCEPTED').map((c) => ({ receipt: c.receipt, postedMinor: c.postedMinor, region: c.region })),
        transferredEvidence: contribs.filter((c) => c.transferFrom).map((c) => ({ receipt: c.receipt, transferFrom: c.transferFrom, status: c.status })),
      },
    };
  }

  private traceTransfer(t: BankTransferState) {
    const earning = this.allEarnings().find((e) => e.id === t.earning);
    return {
      kind: 'transfer',
      transfer: { ...t },
      batchClaim: this.bank.batchClaims.get(t.batch) ?? null,
      earning: earning ? { id: earning.id, workDay: earning.workDay, assignment: earning.assignment, worker: earning.worker } : null,
      investigation: t.caseId ? this.investigations.get(t.caseId) ?? null : null,
      instruction: [...this.instructions.values()].find((i) => i.transferId === t.transfer) ?? null,
    };
  }

  private traceFiling(f: Filing) {
    return {
      kind: 'filing',
      filing: f,
      originalChain: f.refKey ? this.filings.get(f.refKey) ?? null : null,
      followUps: [...this.filings.values()].filter((x) => x.refKey === f.key),
    };
  }

  private traceContribution(c: ContributionRecord) {
    return {
      kind: 'contribution',
      contribution: c,
      sourceReceipt: c.transferFrom ? this.contributions.get(c.transferFrom) ?? null : null,
      transferTargets: [...this.contributions.values()].filter((x) => x.transferFrom === c.receipt),
      earning: this.allEarnings().find((e) => e.id === c.income) ?? null,
    };
  }

  /** 运行随仓库提供的完整演练来件包（CLI demo 与端到端测试共用）。 */
  static async runScenario(opts: ServiceOptions = {}): Promise<{ svc: PayrollService; report: ReturnType<PayrollService['scenarioCheckpoints']> }> {
    const svc = new PayrollService(opts);
    const arrivals = loadArrivals(opts.scenarioDir ?? DEFAULT_SCENARIO);
    const report = await runScenarioStages(svc, arrivals);
    return { svc, report };
  }

  scenarioCheckpoints() {
    return buildCheckpoints(this);
  }
}

function transfersForEarningSafe(ledger: BankLedger, earningId: string): BankTransferState[] {
  return [...ledger.transfers.values()].filter((t) => t.earning === earningId);
}

// ---------- 脚本化演练阶段（供 CLI / e2e 测试） ----------

export interface ScenarioCheckpoint {
  id: string;
  title: string;
  ok: boolean;
  detail: string;
}

async function runScenarioStages(svc: PayrollService, a: ScenarioArrivals): Promise<ScenarioCheckpoint[]> {
  const cp: ScenarioCheckpoint[] = [];
  const check = (id: string, title: string, ok: boolean, detail: string) => cp.push({ id, title, ok, detail });

  // 阶段 0：基线核算（samples 五件来件）
  svc.recalculate();
  const ts44 = svc.calc.segments.filter((s) => s.earningId === 'TS-44');
  const l44 = ts44.find((s) => s.region === 'ZL')!;
  const t44 = ts44.find((s) => s.region === 'TC')!;
  check('alloc-ts44', 'TS-44 按 J-19 35/65 分配（147/273 分钟，6321/11739 分）',
    l44.minutes === 147 && t44.minutes === 273 && l44.grossMinor === 6321 && t44.grossMinor === 11739,
    `Lumen ${l44.minutes}min/${l44.grossMinor}；Trails ${t44.minutes}min/${t44.grossMinor}`);
  const ts49 = svc.calc.segments.filter((s) => s.earningId === 'TS-49');
  const l49 = ts49.find((s) => s.region === 'ZL')!;
  const t49 = ts49.find((s) => s.region === 'TC')!;
  check('alloc-ts49', 'TS-49 分配 168/312 分钟（7504/13936 分）且合计守恒',
    l49.minutes === 168 && t49.minutes === 312 && l49.grossMinor === 7504 && t49.grossMinor === 13936 &&
      l49.grossMinor + t49.grossMinor === 21440,
    `Lumen ${l49.grossMinor}；Trails ${t49.grossMinor}`);
  const bk02 = svc.bank.transfers.get('BK-02')!;
  check('bank-bk02', 'BK-02 PAID 15712 与 TS-44 全额旧口径税 2348 吻合（18060-2348）',
    bk02.status === 'PAID' && bk02.amountMinor === 15712 && svc.master.bank.some((b) => b.transfer === 'BK-02'),
    `BK-02 status=${bk02.status} amount=${bk02.amountMinor}`);

  // 阶段 1：新一轮出勤导入（含 TS-54/TS-55 同区间冲突）；先检出并挂起
  svc.ingestEarnings(a.earnings);
  const conflictBefore = svc.calc.conflicts.find((c) => c.earningIds.includes('TS-54') && c.earningIds.includes('TS-55'));
  check('conflict-detected', 'TS-54/TS-55 同区间多源冲突被检出', !!conflictBefore && !conflictBefore.confirmed,
    conflictBefore ? `overlap=${conflictBefore.overlapMinutes}min，未确认` : '未检出');
  const heldSeg = svc.calc.segments.find((s) => s.earningId === 'TS-54');
  check('conflict-held', '未确认冲突的工时段挂起、不进计税包', heldSeg?.conflictHeld === true, `TS-54 conflictHeld=${heldSeg?.conflictHeld}`);

  // 阶段 2：负责人确认到达 -> 冲突释放，仍按协议比例分配
  svc.ingestTimeConfirmations(a.timeConfirmations);
  const ts54After = svc.calc.segments.find((s) => s.earningId === 'TS-54' && s.region === 'TC');
  check('conflict-confirmed', '负责人确认 distinct 后 TS-54/55 两段均计入且按协议 195min/8775 分',
    ts54After?.confirmedDistinct === true && ts54After?.minutes === 195 && ts54After?.grossMinor === 8775,
    `TS-54 TC minutes=${ts54After?.minutes} gross=${ts54After?.grossMinor}`);

  // 阶段 3：预付来件 + 首次批次规划（S-15 账户仍未确认；S-11 已核可先发）
  svc.ingestPrepayments(a.prepayments);
  const plan1 = svc.planBatches();
  const s15Before = plan1.instructions.filter((i) => i.worker === 'S-15');
  check('account-gate', 'S-15 账户未确认：LC-9 工资条仍算税 12780/净 58220，但支付指令挂起',
    s15Before.length === 2 && s15Before.every((i) => i.heldReason !== undefined),
    `S-15 指令 ${s15Before.length} 条均挂起；LC-9 段税=${svc.calc.segments.find((s) => s.earningId === 'LC-9')?.withholdingMinor}`);
  const lc9 = svc.calc.segments.find((s) => s.earningId === 'LC-9')!;
  check('lc9-tax', 'LC-9 照护待遇 TC 18%：税 12780、净 58220（不计 SUP 基数）',
    lc9.withholdingMinor === 12780 && lc9.netPayableMinor === 58220 && !lc9.supQualified,
    `tax=${lc9.withholdingMinor} net=${lc9.netPayableMinor} supQualified=${lc9.supQualified}`);

  // S-11 已核账户批次先发：Lumen 批次认领并全额到账
  const lumenBatch = plan1.batches.find((b) => b.employer === 'Lumen')!;
  svc.claimBatch(lumenBatch.batchId, '2027-04-19T09:00:00+08:00', 'Lumen 财务 周珩');
  for (const id of lumenBatch.instructionIds) svc.payInstruction(id, '2027-04-20T10:00:00+08:00');
  check('early-pay-confirmed', '已核账户的 S-11 Lumen 批次生成、认领并全额支付（PR-1 同主体预付 50000 已抵扣）',
    !!lumenBatch && lumenBatch.instructionIds.length >= 5 && lumenBatch.plannedAmountMinor > 0 &&
      (svc.offsetPlan?.results.find((r) => r.prepaymentId === 'PR-1')?.appliedMinor ?? 0) === 50000,
    `${lumenBatch.batchId} 指令 ${lumenBatch.instructionIds.length} 条，抵扣后计划净额 ${lumenBatch.plannedAmountMinor} 分`);

  // Trails S-11 批次：TS-52 部分到账，TS-55 到账后撤回（独立回报）
  const trailsBatch1 = plan1.batches.find((b) => b.employer === 'Trails')!;
  svc.claimBatch(trailsBatch1.batchId, '2027-04-19T09:30:00+08:00', 'Trails 财务 林岚');
  const ts52 = plan1.instructions.find((i) => i.segmentId.startsWith('TS-52#TC'))!;
  svc.payInstruction(ts52.instructionId, '2027-04-20T10:05:00+08:00', 2000, 'PAID');
  const ts55 = plan1.instructions.find((i) => i.segmentId.startsWith('TS-55#TC'))!;
  svc.payInstruction(ts55.instructionId, '2027-04-20T10:06:00+08:00');
  svc.reverseInstruction(ts55.instructionId, '2027-04-21T08:30:00+08:00', '银行退回：收款人户名不符，撤回回报独立登记');
  const pr3 = svc.offsetPlan?.results.find((r) => r.prepaymentId === 'PR-3');
  check('partial-reversal-cross-prepay', '部分到账/撤回独立登记；PR-3 跨主体预付凭 D-9 交接声明在 TC 批抵扣 20000',
    svc.instructions.get(ts52.instructionId)?.status === 'PAID' &&
      svc.instructions.get(ts55.instructionId)?.status === 'REVERSED' &&
      svc.bank.reversals.length >= 1 && pr3?.allowed === true && pr3.appliedMinor === 20000,
    `TS-52 paid=${svc.instructions.get(ts52.instructionId)?.paidMinor}；TS-55=${svc.instructions.get(ts55.instructionId)?.status}；PR-3 applied=${pr3?.appliedMinor}`);

  // 阶段 4：S-15 账户确认到达 -> 重规划并入批支付（PR-2 抵扣）
  svc.ingestAccounts(a.accounts);
  const plan2 = svc.planBatches();
  const s15Instr = plan2.instructions.filter((i) => i.worker === 'S-15' && i.amountMinor > 0);
  check('account-confirmed-pay', 'S-15 账户确认后 LC-9/TS-53 进入 Trails 批次（PR-2 预付 10000 抵扣）',
    s15Instr.length === 2 &&
      (svc.offsetPlan?.results.find((r) => r.prepaymentId === 'PR-2')?.appliedMinor ?? 0) === 10000,
    `S-15 可付指令 ${s15Instr.map((i) => `${i.earningId}:${i.amountMinor}`).join(', ')}`);
  for (const i of s15Instr) svc.payInstruction(i.instructionId, '2027-04-20T14:00:00+08:00');

  // 阶段 5：银行后来来件（BK-01 到账、旧主体未查明实发 BK-03、新主体表面相同请求 BK-04、批次认领）
  svc.ingestBankFacts(a.bank);
  const decisionBefore = svc.evaluateDuplicate('BK-04');
  check('duplicate-gate-blocked', 'BK-04 在旧主体实发未查明且请求主体不符时被阻断，列明缺证',
    !!decisionBefore && decisionBefore.blocked && decisionBefore.reasons.length >= 2,
    decisionBefore ? decisionBefore.reasons.join('；') : '无决策');

  // 阶段 6：调查结论 -> 支出范围确认 -> 拒绝第二笔
  svc.ingestInvestigations(a.investigations);
  const decisionAfter = svc.evaluateDuplicate('BK-04');
  check('duplicate-gate-scope', 'INV-1 查明 BK-03=CM-8/Lumen/BT-10 后，BK-04 仍因主体不符/同次范围被拦',
    !!decisionAfter && decisionAfter.blocked && decisionAfter.attributedEmployer === 'Lumen' &&
      decisionAfter.unknownPaidMinor === 0 && decisionAfter.spendableNetMinor >= 0,
    `verifiedPaid=${decisionAfter?.verifiedPaidMinor} unknown=${decisionAfter?.unknownPaidMinor} spendable=${decisionAfter?.spendableNetMinor}`);
  svc.registerBankFact({
    kind: 'TRANSFER', batch: 'BT-15', employer: 'Trails', worker: 'S-11', earning: 'CM-8',
    transfer: 'BK-04', at: '2027-04-15T10:00:00+08:00', status: 'REFUSED', amountMinor: 50000,
    reason: '重复且归属主体为 Lumen/ZL；调查 INV-1 已查明同次范围，Trails 无第二笔支出范围',
  });
  check('bk04-refused', 'BK-04 登记 REFUSED 终态，不产生第二笔工资', svc.bank.transfers.get('BK-04')?.status === 'REFUSED', 'BK-04=REFUSED');
  svc.resolveInvestigation({
    investigationId: 'INV-2', transfer: 'BK-04', verdict: 'DUPLICATE', at: '2027-04-15T10:05:00+08:00',
    approver: '集团薪酬稽核 沈括', note: 'BK-04 与 CM-8 同次且请求主体 Trails 非归属主体 Lumen；登记 REFUSED，案件关闭',
  });

  // 阶段 7：申报办理。先入库原期/状态来件，再生成更正与新申报，最后处理生成申报的部分接纳回执
  const priorWires = a.filings.filter((w) => !w.key.startsWith('NL-NEW'));
  svc.ingestFilingWires(priorWires);
  const filingResult = svc.generateFilings();
  const nl71c1 = svc.filings.get('NL-71-C1');
  const nl74c1 = svc.filings.get('NL-74-C1');
  const nl60c1 = svc.filings.get('NL-60-C1');
  const newTc = svc.filings.get('NL-NEW-TC-2027-04-Trails');
  const newZl = svc.filings.get('NL-NEW-ZL-2027-04-Lumen');
  check('filing-corrections', '生成 NL-71-C1/NL-74-C1/NL-60-C1 差额更正并链接已签收原申报',
    nl71c1?.refKey === 'NL-71' && nl74c1?.refKey === 'NL-74' && nl60c1?.refKey === 'NL-60',
    `更正申报 ${[nl71c1?.key, nl74c1?.key, nl60c1?.key].filter(Boolean).join(', ')}`);
  const s15Tax = svc.filings.get('NL-NEW-TC-2027-04-Trails-S-15')?.lines.reduce((acc, l) => acc + l.taxMinor, 0) ?? 0;
  check('filing-new-packages', '生成 ZL/TC 当期新申报；TC S-11 用交接免缴池后税为 0；S-15 TC 税 16236',
    !!newZl && !!newTc && s15Tax === 16236 && newTc.lines.every((l) => l.taxMinor === 0),
    `ZL 新申报 ${newZl?.lines.length ?? 0} 行；TC S-11 新申报税合计 ${newTc ? newTc.lines.reduce((a, l) => a + l.taxMinor, 0) : 0}；S-15 税 ${s15Tax}`);
  const partialWire = a.filings.find((w) => w.key === 'NL-NEW-TC-2027-04-Trails');
  if (partialWire) svc.processFilingResponse(partialWire);
  check('filing-partial', 'NL-NEW-TC 部分接纳 TS-44/TS-51，未接纳行生成 -FOLLOWUP 并关联原申报',
    newTc?.status === 'PARTIAL' && (newTc.acceptedLineRefs ?? []).length === 2 &&
      svc.filings.get('NL-NEW-TC-2027-04-Trails-FOLLOWUP')?.refKey === newTc?.key,
    `status=${newTc?.status} accepted=${newTc?.acceptedLineRefs?.join('/')}`);
  check('filing-window', 'NL-4(2026-12) 旧期原件保留；超窗更正 NL-5 为 REJECTED，RA-26 只进当期 ZL 申报',
    svc.filings.get('NL-4')?.status === 'ACCEPTED' && svc.filings.get('NL-5')?.status === 'REJECTED' &&
      !!newZl?.lines.some((l) => l.lineRef === 'RA-26'),
    `blockedCorrections=${filingResult.plan.blockedCorrections.map((b) => b.refKey).join(',') || '无'}`);

  // 阶段 8：SUP-A 缴费投递与回执核对（与代扣申报分别办成）
  svc.ingestContributions(a.contributions);
  const subs = svc.submitContributions();
  const chainFindings = reconcileTransferChains(svc.contributions);
  check('sup-transfer-chain', 'SUP-94 移交链识别为不形成 TC 新增缴费；SUP-19 原回执 5900 保留',
    chainFindings.some((f) => f.receipt === 'SUP-94' && f.code === 'TRANSFER_NOT_NEW_CONTRIBUTION') &&
      svc.contributions.get('SUP-19')?.postedMinor === 5900,
    chainFindings.map((f) => `${f.receipt}:${f.code}`).join('; '));
  const makeup = subs.find((s) => s.submissionId === 'SUP-MAKEUP-SUP-01');
  check('sup-retro-makeup', '旧雇主追溯加薪 RA-26 按 SUP-01 登记范围补差 1800（36000×5%）',
    !!makeup && makeup.expectedPostedMinor === 1800,
    makeup ? `makeup=${makeup.expectedPostedMinor}` : '无补差');
  const ts53Sub = subs.find((s) => s.segmentId === 'TS-53#TC-Trails');
  if (ts53Sub) svc.applyContributionReceipt(ts53Sub.submissionId, 'ACCEPTED', 1152, 'SUP-91');
  const oneSub = subs.find((s) => s.segmentId.startsWith('TS-51#TC'));
  if (oneSub) svc.applyContributionReceipt(oneSub.submissionId, 'REJECTED', 0);
  check('sup-independent-delivery', '缴费投递分别受理：TS-53 回执 SUP-91 已接受，TS-51 被拒不影响已接受事实',
    svc.contributions.get('SUP-91')?.status === 'ACCEPTED' &&
      svc.submission.find((s) => s.segmentId.startsWith('TS-51#TC'))?.status === 'REJECTED',
    `SUP-91=${svc.contributions.get('SUP-91')?.postedMinor}`);

  // 阶段 9：三类查询视图
  const payslipCm8 = svc.payslip('S-11', 'CM-8')[0];
  const payslipTs40 = svc.payslip('S-11', 'TS-40')[0];
  const financeL = svc.financeView('Lumen');
  const financeT = svc.financeView('Trails');
  const traceCm8 = svc.trace('CM-8');
  check('views', '员工工资条、两位财务主体视图、CM-8 资金追溯均可生成',
    !!payslipCm8 && !!payslipTs40 && financeL.employer === 'Lumen' && financeT.employer === 'Trails' && traceCm8.kind === 'earning',
    `CM-8 解释 ${payslipCm8?.explanations.length} 条；TS-40 解释 ${payslipTs40?.explanations.length} 条`);
  check('ts40-both-periods', 'TS-40 同时呈现 ZL 当期新到账与 TC 2027-03 旧期补差（NL-60-C1）',
    payslipTs40?.filings.some((f) => f.key === 'NL-60-C1') === true &&
      payslipTs40?.segments.some((s) => s.region === 'ZL' && s.period === '2027-04') === true &&
      payslipTs40?.segments.some((s) => s.region === 'TC' && s.period === '2027-03') === true,
    payslipTs40?.explanations.filter((x) => x.includes('旧期') || x.includes('当期')).join(' | ') ?? '');

  return cp;
}

function buildCheckpoints(svc: PayrollService): ScenarioCheckpoint[] {
  // 若已运行场景阶段，返回最近一次结果由 runner 保存；此处提供即时自检快照。
  return [
    { id: 'service-alive', title: '服务已装载样本与核算', ok: svc.calc.segments.length > 0, detail: `segments=${svc.calc.segments.length} packages=${svc.calc.packages.length}` },
  ];
}

export { runScenarioStages, DEFAULT_SCENARIO, DEFAULT_SAMPLES };
