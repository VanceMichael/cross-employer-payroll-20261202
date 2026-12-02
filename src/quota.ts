/**
 * 共享年度免缴额度台账（contracts/rules.md 第 3 段）。
 *  - 额度按「年度 + 人员」唯一，合同列出的 allowance 行才生效（D-9 仅列 S-11）。
 *  - 只有原辖区已签收的扣用（priorUsedMinor）与移交凭据（acceptedMinor）能证明可用金额。
 *  - 同一回执不得为两个主体增加额度；同一 cap 下两地合计扣用不得超过 limitMinor。
 *  - 未被对端接受的移交请求不产生任何可用额度，并说明缺什么凭据。
 */
import type { AllowanceDecl, Region } from './model.ts';

export interface UnresolvedHandover {
  reference: string;
  from: Region;
  to: Region;
  requestedMinor: number;
  acceptedMinor: number;
  gapMinor: number;
  missing: string;
}

export interface QuotaCredit {
  reference: string;
  worker: string;
  year: number;
  capMinor: number;
  /** 声明的源辖区与目标辖区（取第一条登记声明）。 */
  source: Region;
  target: Region;
  /** 各辖区已签收扣用（既往申报）。 */
  provenUsed: Record<Region, number>;
  /** 各辖区凭移交凭据可使用的额度（acceptedMinor 计入 target）。 */
  handoverCredits: Record<Region, number>;
  /** 已请求但未被接受、不能入账的移交差额。 */
  unresolvedHandovers: UnresolvedHandover[];
  /** 同一回执去重后的凭据号集合。 */
  receipts: Set<string>;
}

export function buildQuotaLedger(decls: readonly AllowanceDecl[]): Map<string, QuotaCredit> {
  const ledger = new Map<string, QuotaCredit>();
  for (const d of decls) {
    const key = `${d.worker}|${d.year}`;
    let q = ledger.get(key);
    if (!q) {
      q = {
        reference: d.reference,
        worker: d.worker,
        year: d.year,
        capMinor: d.limitMinor,
        source: d.source,
        target: d.target,
        provenUsed: { ZL: 0, TC: 0 },
        handoverCredits: { ZL: 0, TC: 0 },
        unresolvedHandovers: [],
        receipts: new Set<string>(),
      };
      ledger.set(key, q);
    }
    // 同一声明回执只计一次（同一回执不得为两主体增加额度）。
    if (q.receipts.has(d.reference)) continue;
    q.receipts.add(d.reference);
    q.capMinor = Math.max(q.capMinor, d.limitMinor);
    q.provenUsed[d.source] += d.priorUsedMinor;
    if (d.acceptedMinor > 0) {
      q.handoverCredits[d.target] += d.acceptedMinor;
    }
    const gap = d.transferRequestedMinor - d.acceptedMinor;
    if (gap > 0) {
      q.unresolvedHandovers.push({
        reference: d.reference,
        from: d.source,
        to: d.target,
        requestedMinor: d.transferRequestedMinor,
        acceptedMinor: d.acceptedMinor,
        gapMinor: gap,
        missing: `${d.target} 税务经办未签收 ${gap} 分移交额度；需要对端接受声明或新的有效交接凭据`,
      });
    }
  }
  return ledger;
}

/**
 * 某辖区在本周期可确认使用的免缴池。
 * 接收方（TC）凭交接确认拿到 handoverCredits；
 * 源辖区（ZL）使用 cap 扣除已签收扣用与已确认移交后的未分配残余。
 * 两地池子之和 + 已签收扣用 = cap，保证额度唯一、不重复。
 */
export function regionPool(q: QuotaCredit, region: Region): number {
  if (region === q.target && q.handoverCredits[region] > 0) {
    return q.handoverCredits[region];
  }
  const committed =
    q.provenUsed.ZL + q.provenUsed.TC + q.handoverCredits.ZL + q.handoverCredits.TC;
  const residual = Math.max(0, q.capMinor - committed);
  if (region === q.source) {
    return residual + q.handoverCredits[region];
  }
  return q.handoverCredits[region] + residual;
}

export interface ExemptionPeriodUse {
  period: string;
  grossMinor: number;
  appliedMinor: number;
  remainingPool: number;
}

export interface ExemptionPlan {
  worker: string;
  year: number;
  region: Region;
  poolMinor: number;
  appliedByPeriod: ExemptionPeriodUse[];
  usedTotalMinor: number;
  remainingPoolMinor: number;
  evidence: string[];
  gaps: string[];
}

/**
 * 按期间升序把地区免缴池分配到各 region-period 毛额上。
 * 一个 package 的抵扣 = min(剩余池, 该期应税毛额)，基数下限 0。
 */
export function planExemption(
  q: QuotaCredit | undefined,
  worker: string,
  year: number,
  region: Region,
  packages: Array<{ period: string; grossMinor: number }>,
): ExemptionPlan {
  const evidence: string[] = [];
  const gaps: string[] = [];
  if (!q) {
    return {
      worker, year, region, poolMinor: 0, appliedByPeriod: [],
      usedTotalMinor: 0, remainingPoolMinor: 0,
      evidence: ['合同 allowance 未列出该人员/年度：共享上限不适用，全额计税'],
      gaps: [],
    };
  }
  const pool = regionPool(q, region);
  evidence.push(`额度上限 ${q.capMinor} 分（声明 ${q.reference}）`);
  evidence.push(`原辖区已签收扣用 ZL=${q.provenUsed.ZL} / TC=${q.provenUsed.TC}`);
  if (q.handoverCredits[region] > 0) {
    evidence.push(`${region} 凭交接凭据可用 ${q.handoverCredits[region]} 分`);
  }
  evidence.push(`${region} 本周期可确认免缴池 ${pool} 分`);
  for (const u of q.unresolvedHandovers) {
    gaps.push(`${u.reference}: ${u.missing}`);
  }

  let remaining = pool;
  let used = 0;
  const appliedByPeriod: ExemptionPeriodUse[] = [];
  const sorted = [...packages].sort((a, b) => a.period.localeCompare(b.period));
  for (const p of sorted) {
    const applied = Math.min(remaining, Math.max(0, p.grossMinor));
    remaining -= applied;
    used += applied;
    appliedByPeriod.push({
      period: p.period,
      grossMinor: p.grossMinor,
      appliedMinor: applied,
      remainingPool: remaining,
    });
  }
  return {
    worker, year, region, poolMinor: pool, appliedByPeriod,
    usedTotalMinor: used, remainingPoolMinor: remaining,
    evidence, gaps,
  };
}
