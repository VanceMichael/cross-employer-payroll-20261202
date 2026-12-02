/**
 * SUP-A 补充待遇与两地缴费回执核对（contracts/rules.md 第 7 段 + contributions.ndjson）。
 *  - 缴费按机关核定基数与具体回执办理；服务测算值与回执不一致时只报告差异，不覆盖回执。
 *  - 跨主体移交只承认原回执注明的实际已缴金额与对应合格收入，不能作为另一地新增缴费。
 *  - 同一借调分配已按分钟切分，各地只对自己的份额做最低补足，不会为同一迟发期造两份补足。
 *  - 税务代缴与待遇缴费各自核定、分别投递；一边失败保留另一边已接受事实。
 */
import type { ContributionRecord, Region } from './model.ts';
import type { PayrollCalc, Segment } from './payroll.ts';

export interface ContributionFinding {
  code: string;
  level: 'ok' | 'warning' | 'error';
  receipt?: string;
  message: string;
}

/** 按回执号合并来件（后来的状态事件覆盖快照，但保留所有记录在 history 语义由调用方决定）。 */
export function mergeContributions(
  baseline: readonly ContributionRecord[],
  arrivals: readonly ContributionRecord[],
): Map<string, ContributionRecord> {
  const map = new Map<string, ContributionRecord>();
  for (const c of baseline) map.set(c.receipt, { ...c });
  for (const c of arrivals) {
    const prev = map.get(c.receipt);
    map.set(c.receipt, prev ? { ...prev, ...c } : { ...c });
  }
  return map;
}

/** 某收入在某地区已被机关 ACCEPTED 的缴费回执（用于工资条实际扣款口径）。 */
export function acceptedContributionFor(
  contribs: ReadonlyMap<string, ContributionRecord>,
  earningId: string,
  region: Region,
): ContributionRecord | undefined {
  return [...contribs.values()].find(
    (c) => c.income === earningId && c.region === region && c.status === 'ACCEPTED' && c.postedMinor > 0,
  );
}

/**
 * 核对移交链：transferFrom 必须指向存在的原回执，且原回执同收入、不同地区、有实际已缴。
 * 被 REFERRED/REJECTED 的移交行不得在目标地产生新缴费额度。
 */
export function reconcileTransferChains(
  contribs: ReadonlyMap<string, ContributionRecord>,
): ContributionFinding[] {
  const findings: ContributionFinding[] = [];
  for (const c of contribs.values()) {
    if (!c.transferFrom) continue;
    const source = contribs.get(c.transferFrom);
    if (!source) {
      findings.push({ level: 'error', code: 'TRANSFER_SOURCE_MISSING', receipt: c.receipt, message: `移交回执 ${c.receipt} 指向的原回执 ${c.transferFrom} 不存在` });
      continue;
    }
    if (source.income !== c.income) {
      findings.push({ level: 'error', code: 'TRANSFER_INCOME_MISMATCH', receipt: c.receipt, message: `移交 ${c.receipt} 与原回执 ${c.transferFrom} 的合格收入不一致` });
    }
    if (source.region === c.region) {
      findings.push({ level: 'error', code: 'TRANSFER_SAME_REGION', receipt: c.receipt, message: `移交双方同属 ${c.region}，不是跨主体移交` });
    }
    if (source.postedMinor <= 0) {
      findings.push({ level: 'error', code: 'TRANSFER_NO_POSTED', receipt: c.receipt, message: `原回执 ${c.transferFrom} 没有实际已缴金额` });
    }
    if (c.status === 'ACCEPTED' && c.region !== source.region) {
      findings.push({
        level: 'warning', code: 'CROSS_REGION_CREDIT', receipt: c.receipt,
        message: `跨主体回执 ${c.receipt} 被 ${c.region} 接受；仅可引用原回执 ${source.receipt} 的实际已缴 ${source.postedMinor} 分与收入 ${source.income}，不得计为 ${c.region} 新增缴费`,
      });
    }
    if (c.status === 'REFERRED' || c.status === 'REJECTED') {
      findings.push({
        level: 'ok', code: 'TRANSFER_NOT_NEW_CONTRIBUTION', receipt: c.receipt,
        message: `移交请求 ${c.receipt}（${c.status}）不形成 ${c.region} 新增缴费；可查证原回执 ${source.receipt} 已缴 ${source.postedMinor} 分`,
      });
    }
  }
  return findings;
}

export interface SupSubmission {
  submissionId: string;
  segmentId: string;
  receipt?: string;
  region: Region;
  employer: string;
  employee: string;
  period: string;
  income: string;
  grossEligibleMinor: number;
  employeeRate: number;
  expectedPostedMinor: number;
  topUpMinor: number;
  /** 若该段已有机关回执，记录实际已缴与核定基数差异。 */
  settledReceipt?: { receipt: string; postedMinor: number; assessedBaseMinor?: number };
  status: 'PENDING' | 'ACCEPTED' | 'PARTIAL' | 'REJECTED';
  note?: string;
}

/**
 * 为核算段生成 SUP-A 缴费投递：已有 ACCEPTED 回执的段只做差异核对，不重复投递；
 * 其余段按规则测算生成待投递。最低补足只来自该段自己的分配分钟，杜绝重复补足。
 */
export function buildSupSubmissions(
  calc: PayrollCalc,
  contribs: ReadonlyMap<string, ContributionRecord>,
): SupSubmission[] {
  const out: SupSubmission[] = [];
  for (const s of calc.segments) {
    if (s.conflictHeld || !s.supQualified) continue;
    const settled = acceptedContributionFor(contribs, s.earningId, s.region);
    const base = settled?.grossEligibleMinor ?? s.supBaseMinor;
    const expected = settled ? settled.postedMinor : s.supContribExpectedMinor;
    out.push({
      submissionId: `SUP-SUB-${s.segmentId}`,
      segmentId: s.segmentId,
      receipt: settled?.receipt,
      region: s.region,
      employer: s.employer,
      employee: s.worker,
      period: s.period,
      income: s.earningId,
      grossEligibleMinor: base,
      employeeRate: s.supRate,
      expectedPostedMinor: expected,
      topUpMinor: s.topUpMinor,
      settledReceipt: settled
        ? { receipt: settled.receipt, postedMinor: settled.postedMinor, assessedBaseMinor: settled.grossEligibleMinor }
        : undefined,
      status: settled ? settled.status === 'ACCEPTED' ? 'ACCEPTED' : 'PENDING' : 'PENDING',
      note: settled
        ? settled.grossEligibleMinor && settled.grossEligibleMinor !== s.supBaseMinor
          ? `机关核定基数 ${settled.grossEligibleMinor} 与规则测算 ${s.supBaseMinor} 不同，按回执 ${settled.receipt} 办理；差额 ${s.supBaseMinor - settled.grossEligibleMinor} 留档`
          : `已有回执 ${settled.receipt} 实际缴费 ${settled.postedMinor}`
        : s.topUpMinor > 0
          ? `含最低补足 ${s.topUpMinor}（${s.region} 小时下限），按分配后 ${s.minutes} 分钟判断`
          : undefined,
    });
  }
  return out;
}

/**
 * 旧雇主追溯加薪的缴费补差：按已登记原回执对应的合格收入范围，
 * 对加薪覆盖的新增收入按当地费率计算缴费差额；不跨主体、不重复。
 */
export function retroactiveContributionMakeup(args: {
  priorReceipt: ContributionRecord;
  raiseGrossMinor: number;
  rate: number;
  at: string;
}): SupSubmission {
  const { priorReceipt, raiseGrossMinor, rate, at } = args;
  return {
    submissionId: `SUP-MAKEUP-${priorReceipt.receipt}`,
    segmentId: `MAKEUP-${priorReceipt.income}`,
    region: priorReceipt.region,
    employer: priorReceipt.employer,
    employee: priorReceipt.employee,
    period: priorReceipt.period,
    income: priorReceipt.income,
    grossEligibleMinor: raiseGrossMinor,
    employeeRate: rate,
    expectedPostedMinor: Math.round(raiseGrossMinor * rate),
    topUpMinor: 0,
    status: 'PENDING',
    note: `追溯加薪 ${raiseGrossMinor} 分覆盖原回执 ${priorReceipt.receipt}（已缴 ${priorReceipt.postedMinor}，核定基数 ${priorReceipt.grossEligibleMinor}）的收入范围；按登记缴费差额补办，投递时间 ${at}`,
  };
}

/** 财务核对：某主体名下各收入的 SUP 已扣 / 尚可扣清单。 */
export function financeContributionLedger(
  employer: string,
  calc: PayrollCalc,
  contribs: ReadonlyMap<string, ContributionRecord>,
): Array<{
  earningId: string;
  region: Region;
  segment: Segment;
  ruleExpectedMinor: number;
  settledReceipt?: string;
  settledPostedMinor: number;
  stillDeductibleMinor: number;
  evidence: string;
}> {
  const rows = [];
  for (const s of calc.segments) {
    if (s.employer !== employer || !s.supQualified || s.conflictHeld) continue;
    const settled = acceptedContributionFor(contribs, s.earningId, s.region);
    const settledPosted = settled?.postedMinor ?? 0;
    rows.push({
      earningId: s.earningId,
      region: s.region,
      segment: s,
      ruleExpectedMinor: s.supContribExpectedMinor,
      settledReceipt: settled?.receipt,
      settledPostedMinor: settledPosted,
      // 本主体尚可扣 = 规则测算与已回执之差（仅当无回执时为全额；有回执按机关核定，不再补扣差额）
      stillDeductibleMinor: settled ? 0 : s.supContribExpectedMinor,
      evidence: settled
        ? `回执 ${settled.receipt}（${settled.status}）核定基数 ${settled.grossEligibleMinor ?? '—'}，已缴 ${settledPosted}`
        : '无 accepted 缴费回执：可按规则测算投递/代扣',
    });
  }
  return rows;
}
