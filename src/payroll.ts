/**
 * 核算内核（纯函数）：把人事/工时/佣金/更正来件变成按主体、地区、期间归属的工资段，
 * 完成协议分配、冲突挂起、共享免缴额度抵扣、月度预扣分摊与 SUP-A 待遇测算。
 * 本模块不写状态；银行/申报/缴费的已办事实由 service 层叠加对账。
 */
import type {
  Agreement,
  AllowanceDecl,
  Assignment,
  Earning,
  LoadedSamples,
  Region,
  Scheme,
  TimeConfirmation,
  ValidationIssue,
} from './model.ts';
import {
  agreementApplies,
  allocateByAgreement,
  detectTimeConflicts,
  heldEarningIds,
  type TimeConflict,
} from './allocate.ts';
import { buildQuotaLedger, planExemption, type ExemptionPlan } from './quota.ts';
import {
  SUP_QUALIFIED_KINDS,
  TAXABLE_KINDS,
  fiscalYear,
  inHalfOpen,
  localDateOf,
  minimumTopUp,
  monthKey,
  schemeFor,
  supEmployeeContribution,
  withholding,
  allocateTaxToLines,
} from './rules.ts';
import { roundMinor, minutesToGross } from './money.ts';
import { transfersForEarning } from './bank.ts';
import type { BankLedger } from './bank.ts';

// 重新导出供 service 使用
export type { TimeConflict };

export interface Segment {
  segmentId: string;
  earningId: string;
  worker: string;
  employer: string;
  region: Region;
  currency: 'XLC';
  kind: Earning['kind'];
  source: string;
  workDay: string;
  /** 该段按所属辖区申报基础解析出的期间键 YYYY-MM。 */
  period: string;
  periodBasis: 'cash' | 'earning';
  attributionKind: 'assignment' | 'agreement' | 'explicit';
  assignmentId: string;
  agreementId?: string;
  minutes?: number;
  rateHourlyMinor?: number;
  /** 归属该主体的工资毛额（分，分配取整并守恒）。 */
  grossMinor: number;
  /** SUP-A 小时最低补足（计入应发与合格基数）。 */
  topUpMinor: number;
  /** 计入所得税基数的毛额 = gross + topUp。 */
  taxableGrossMinor: number;
  supQualified: boolean;
  supBaseMinor: number;
  supRate: number;
  supContribExpectedMinor: number;
  taxRate: number;
  /** 包级税额分摊到本线的预扣税。 */
  withholdingMinor: number;
  /** 规则口径净款 = 应税毛额 - 预扣税 - 预期 SUP 员工缴费。 */
  netPayableMinor: number;
  packageId: string;
  conflictHeld: boolean;
  confirmedDistinct: boolean;
  accountConfirmed: boolean;
  cashDate: string;
  correctionRef?: string;
  applicableFrom?: string;
  applicableTo?: string;
  note?: string;
}

export interface TaxPackage {
  packageId: string;
  worker: string;
  region: Region;
  period: string;
  fiscalYear: number;
  basis: 'cash' | 'earning';
  taxRate: number;
  grossMinor: number;
  exemptionMinor: number;
  taxableBaseMinor: number;
  taxMinor: number;
  segmentIds: string[];
  exemptionEvidence: string[];
  exemptionGaps: string[];
}

export interface PayrollCalc {
  segments: Segment[];
  packages: TaxPackage[];
  conflicts: TimeConflict[];
  quotaPlans: ExemptionPlan[];
  issues: ValidationIssue[];
  /** 每个收入原件的完整毛额（分配前）。 */
  earningGross: Map<string, number>;
}

export interface CalcInput {
  master: Pick<LoadedSamples, 'people' | 'assignment' | 'agreements' | 'schemes' | 'allowance'>;
  earnings: readonly Earning[];
  confirmations: readonly TimeConfirmation[];
  /** 已确认收款账户的员工集合（people.account 非空与账户确认来件合并）。 */
  confirmedAccounts: ReadonlySet<string>;
  /** 银行台账（用于现金交付日；可空）。 */
  bank?: BankLedger;
  /** 尚未有银行事实的工资段使用的本轮发薪日（YYYY-MM-DD 或 ISO）。 */
  cyclePayday: string;
  now?: string;
}

function employerRegionMap(assignments: readonly Assignment[]): Map<string, Region> {
  const m = new Map<string, Region>();
  for (const a of assignments) {
    if (!m.has(a.employer)) m.set(a.employer, a.region);
  }
  return m;
}

/** 取收入的现金交付日期：银行 PAID 事件优先，其次最近银行事件，再次 earning.paidAt，最后本轮发薪日。 */
export function resolveCashDate(e: Earning, bank: BankLedger | undefined, cyclePayday: string): string {
  if (e.paidAt) return localDateOf(e.paidAt);
  if (bank) {
    const ts = transfersForEarning(bank, e.id);
    const paidStates = ts.filter((t) => t.status === 'PAID');
    const paidEvents = paidStates
      .flatMap((t) => t.history)
      .filter((h) => h.status === 'PAID')
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    if (paidEvents[0]) return localDateOf(paidEvents[0].at);
    const latest = ts
      .flatMap((t) => t.history)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    if (latest) return localDateOf(latest.at);
  }
  return localDateOf(cyclePayday);
}

/** TC（实际发生期基础）的归属期间；绩效/待遇领用归支付期，补发按适用时段。 */
export function resolveEarningPeriod(e: Earning, cashDate: string): string {
  switch (e.kind) {
    case 'clock':
      return monthKey(e.workDay);
    case 'commission':
    case 'careAllowance':
    case 'allowance':
      return monthKey(cashDate);
    case 'backpay':
    case 'supplement':
      return e.applicableFrom ? monthKey(e.applicableFrom) : monthKey(e.workDay);
    default:
      return monthKey(e.workDay);
  }
}

interface RawSegment {
  earning: Earning;
  employer: string;
  region: Region;
  attributionKind: Segment['attributionKind'];
  assignmentId: string;
  agreementId?: string;
  minutes?: number;
  rateHourlyMinor?: number;
  grossMinor: number;
  cashDate: string;
}

export function calculatePayroll(input: CalcInput): PayrollCalc {
  const { master, earnings, confirmations, confirmedAccounts, bank, cyclePayday } = input;
  const issues: ValidationIssue[] = [];
  const jobsById = new Map(master.assignment.map((a) => [a.id, a]));
  const agreementsById = new Map(master.agreements.map((a) => [a.agreement, a]));
  const employerRegion = employerRegionMap(master.assignment);
  const schemes: readonly Scheme[] = master.schemes;

  // 1) 引用与任职事实校验
  for (const e of earnings) {
    const job = jobsById.get(e.assignment);
    if (!job) {
      issues.push({ level: 'error', code: 'ASSIGNMENT_MISSING', message: `收入 ${e.id} 指向不存在的任职 ${e.assignment}`, ref: e.id });
      continue;
    }
    if (job.worker !== e.worker) {
      issues.push({ level: 'error', code: 'WORKER_MISMATCH', message: `收入 ${e.id} 的员工 ${e.worker} 与任职 ${e.assignment} 的员工 ${job.worker} 不一致`, ref: e.id });
    }
    if (!inHalfOpen(e.workDay, job.from, job.to)) {
      issues.push({
        level: 'error', code: 'DAY_OUTSIDE_ASSIGNMENT',
        message: `收入 ${e.id} 日期 ${e.workDay} 不在任职 ${e.assignment} 区间 [${job.from}, ${job.to})`, ref: e.id,
      });
    }
    if (e.agreement) {
      const ag = agreementsById.get(e.agreement);
      if (!ag) issues.push({ level: 'error', code: 'AGREEMENT_MISSING', message: `收入 ${e.id} 指向不存在的协议 ${e.agreement}`, ref: e.id });
      else if (ag.worker !== e.worker) issues.push({ level: 'error', code: 'AGREEMENT_WORKER_MISMATCH', message: `协议 ${e.agreement} 不属于 ${e.worker}`, ref: e.id });
    }
  }

  // 2) 工时冲突与挂起
  const conflicts = detectTimeConflicts(earnings, confirmations);
  const held = heldEarningIds(conflicts);

  // 3) 展开为归属段
  const raw: RawSegment[] = [];
  const earningGross = new Map<string, number>();

  for (const e of earnings) {
    const job = jobsById.get(e.assignment);
    const homeEmployer = e.attribution?.employer ?? job?.employer ?? 'UNKNOWN';
    const homeRegion: Region = e.attribution?.region ?? job?.region ?? 'ZL';
    const cashDate = resolveCashDate(e, bank, cyclePayday);

    if (e.kind === 'clock') {
      if (!e.minutes || !e.rateHourlyMinor) {
        issues.push({ level: 'error', code: 'CLOCK_AMOUNT_MISSING', message: `工时收入 ${e.id} 缺少 minutes/rateHourlyMinor`, ref: e.id });
        continue;
      }
      const totalGross = roundMinor(minutesToGross(e.minutes, e.rateHourlyMinor));
      earningGross.set(e.id, totalGross);
      const ag = e.agreement ? agreementsById.get(e.agreement) : undefined;
      const useAgreement = ag && agreementApplies(ag, e.workDay) ? ag : undefined;
      if (e.agreement && !useAgreement) {
        issues.push({ level: 'warning', code: 'AGREEMENT_NOT_APPLICABLE', message: `收入 ${e.id} 的协议 ${e.agreement} 在 ${e.workDay} 不有效或未被双方认可，按原任职归属`, ref: e.id });
      }
      if (useAgreement) {
        const shares = allocateByAgreement(e.minutes, useAgreement);
        const segs = shares.map((s) => ({
          employer: s.employer,
          minutes: s.quantity,
          gross: roundMinor(minutesToGross(s.quantity, e.rateHourlyMinor!)),
        }));
        // 末段吸收取整尾差，保证分段毛额合计 = 原件毛额
        const sum = segs.reduce((a, s) => a + s.gross, 0);
        segs[segs.length - 1]!.gross += totalGross - sum;
        for (const s of segs) {
          const resolvedRegion = employerRegion.get(s.employer);
          if (!resolvedRegion) {
            issues.push({ level: 'error', code: 'EMPLOYER_REGION_UNKNOWN', message: `协议主体 ${s.employer} 没有任何任职记录可确定地区`, ref: e.id });
          }
          raw.push({
            earning: e, employer: s.employer, region: resolvedRegion ?? homeRegion,
            attributionKind: 'agreement', assignmentId: e.assignment, agreementId: useAgreement.agreement,
            minutes: s.minutes, rateHourlyMinor: e.rateHourlyMinor, grossMinor: s.gross, cashDate,
          });
        }
      } else {
        raw.push({
          earning: e, employer: homeEmployer, region: homeRegion,
          attributionKind: e.attribution ? 'explicit' : 'assignment',
          assignmentId: e.assignment, minutes: e.minutes, rateHourlyMinor: e.rateHourlyMinor,
          grossMinor: totalGross, cashDate,
        });
      }
      continue;
    }

    // 非工时收入：grossMinor 直接入账
    const totalGross = e.grossMinor ?? 0;
    earningGross.set(e.id, totalGross);
    if (totalGross <= 0) {
      issues.push({ level: 'warning', code: 'ZERO_GROSS', message: `收入 ${e.id} 毛额为 0`, ref: e.id });
    }
    const ag = e.agreement ? agreementsById.get(e.agreement) : undefined;
    const useAgreement = !e.attribution && ag && agreementApplies(ag, e.workDay) ? ag : undefined;
    if (useAgreement) {
      const shares = allocateByAgreement(totalGross, useAgreement);
      for (const s of shares) {
        const resolvedRegion = employerRegion.get(s.employer);
        if (!resolvedRegion) {
          issues.push({ level: 'error', code: 'EMPLOYER_REGION_UNKNOWN', message: `协议主体 ${s.employer} 无地区映射`, ref: e.id });
        }
        raw.push({
          earning: e, employer: s.employer, region: resolvedRegion ?? homeRegion,
          attributionKind: 'agreement', assignmentId: e.assignment, agreementId: useAgreement.agreement,
          grossMinor: s.quantity, cashDate,
        });
      }
    } else {
      raw.push({
        earning: e, employer: homeEmployer, region: homeRegion,
        attributionKind: e.attribution ? 'explicit' : 'assignment',
        assignmentId: e.assignment, grossMinor: totalGross, cashDate,
      });
    }
  }

  // 4) 组装段（SUP 测算 + 期间解析），冲突挂起段保留可见但不进计税包
  const segments: Segment[] = [];
  for (const r of raw) {
    const e = r.earning;
    const heldConflict = held.has(e.id);
    const conf = conflicts.find((c) => c.earningIds.includes(e.id) && c.confirmed);
    const period = r.region === 'ZL' ? monthKey(r.cashDate) : resolveEarningPeriod(e, r.cashDate);
    const basis: 'cash' | 'earning' = schemeFor(schemes, r.region).basis === 'cash' ? 'cash' : 'earning';
    const supQualified = !heldConflict && SUP_QUALIFIED_KINDS[r.region].has(e.kind);
    const topUp = supQualified && r.minutes ? minimumTopUp(r.minutes, r.grossMinor, r.region, schemes) : 0;
    const supBase = supQualified ? r.grossMinor + topUp : 0;
    const scheme = schemeFor(schemes, r.region);
    const supRate = scheme.supEmployeeRate ?? 0;
    const supExpected = supQualified ? supEmployeeContribution(supBase, r.region, schemes) : 0;
    const taxableGross = r.grossMinor + topUp;
    segments.push({
      segmentId: `${e.id}#${r.region}-${r.employer}`,
      earningId: e.id,
      worker: e.worker,
      employer: r.employer,
      region: r.region,
      currency: 'XLC',
      kind: e.kind,
      source: e.source,
      workDay: e.workDay,
      period,
      periodBasis: basis,
      attributionKind: r.attributionKind,
      assignmentId: r.assignmentId,
      agreementId: r.agreementId,
      minutes: r.minutes,
      rateHourlyMinor: r.rateHourlyMinor,
      grossMinor: r.grossMinor,
      topUpMinor: topUp,
      taxableGrossMinor: taxableGross,
      supQualified,
      supBaseMinor: supBase,
      supRate,
      supContribExpectedMinor: supExpected,
      taxRate: scheme.rate,
      withholdingMinor: 0,
      netPayableMinor: 0,
      packageId: `${e.worker}|${r.region}|${period}`,
      conflictHeld: heldConflict,
      confirmedDistinct: !!conf,
      accountConfirmed: confirmedAccounts.has(e.worker),
      cashDate: r.cashDate,
      correctionRef: e.ref,
      applicableFrom: e.applicableFrom,
      applicableTo: e.applicableTo,
      note: e.note,
    });
  }

  // 5) 汇总计税包（挂起段不进包）
  const packageMap = new Map<string, TaxPackage>();
  for (const s of segments) {
    if (s.conflictHeld || !TAXABLE_KINDS.has(s.kind)) continue;
    let pkg = packageMap.get(s.packageId);
    if (!pkg) {
      pkg = {
        packageId: s.packageId,
        worker: s.worker,
        region: s.region,
        period: s.period,
        fiscalYear: fiscalYear(s.region, `${s.period}-01`),
        basis: s.periodBasis,
        taxRate: s.taxRate,
        grossMinor: 0,
        exemptionMinor: 0,
        taxableBaseMinor: 0,
        taxMinor: 0,
        segmentIds: [],
        exemptionEvidence: [],
        exemptionGaps: [],
      };
      packageMap.set(s.packageId, pkg);
    }
    pkg.grossMinor += s.taxableGrossMinor;
    pkg.segmentIds.push(s.segmentId);
  }

  // 6) 共享免缴额度按 人员|日历年|地区 规划并分配到包
  const quotaLedger = buildQuotaLedger(master.allowance as AllowanceDecl[]);
  const quotaPlans: ExemptionPlan[] = [];
  const packagesByWorkerRegion = new Map<string, TaxPackage[]>();
  for (const pkg of packageMap.values()) {
    const key = `${pkg.worker}|${pkg.region}`;
    const list = packagesByWorkerRegion.get(key) ?? [];
    list.push(pkg);
    packagesByWorkerRegion.set(key, list);
  }
  for (const [key, pkgs] of packagesByWorkerRegion) {
    const [worker, region] = key.split('|') as [string, Region];
    const year = Number(pkgs[0]!.period.slice(0, 4));
    const q = quotaLedger.get(`${worker}|${year}`) ?? quotaLedger.get(`${worker}|2027`);
    const plan = planExemption(q, worker, year, region, pkgs.map((p) => ({ period: p.period, grossMinor: p.grossMinor })));
    quotaPlans.push(plan);
    for (const use of plan.appliedByPeriod) {
      const pkg = pkgs.find((p) => p.period === use.period);
      if (pkg) {
        pkg.exemptionMinor = use.appliedMinor;
        pkg.exemptionEvidence = plan.evidence;
        pkg.exemptionGaps = plan.gaps;
      }
    }
  }

  // 7) 包级税额与行级分摊
  for (const pkg of packageMap.values()) {
    pkg.taxableBaseMinor = Math.max(0, pkg.grossMinor - pkg.exemptionMinor);
    pkg.taxMinor = withholding(pkg.grossMinor, pkg.exemptionMinor, pkg.taxRate);
    const pkgSegments = segments.filter((s) => pkg.segmentIds.includes(s.segmentId));
    const taxes = allocateTaxToLines(pkgSegments.map((s) => s.taxableGrossMinor), pkg.taxMinor);
    pkgSegments.forEach((s, i) => {
      s.withholdingMinor = taxes[i]!;
      s.netPayableMinor = s.taxableGrossMinor - s.withholdingMinor - s.supContribExpectedMinor;
    });
  }
  // 挂起段的净款仍按零税展示（未进入核算），保持字段完整
  for (const s of segments) {
    if (s.conflictHeld) s.netPayableMinor = 0;
  }

  return {
    segments,
    packages: [...packageMap.values()].sort((a, b) =>
      a.worker.localeCompare(b.worker) || a.region.localeCompare(b.region) || a.period.localeCompare(b.period)),
    conflicts,
    quotaPlans,
    issues,
    earningGross,
  };
}

/** 按员工汇总工资段（工资条视图用）。 */
export function segmentsForWorker(calc: PayrollCalc, worker: string): Segment[] {
  return calc.segments.filter((s) => s.worker === worker);
}

/** 同一收入原件的全部归属段（员工按一笔收入查当期与更正）。 */
export function segmentsForEarning(calc: PayrollCalc, earningId: string): Segment[] {
  return calc.segments.filter((s) => s.earningId === earningId);
}
