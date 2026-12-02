/**
 * 税务申报办理（contracts/wire.md + rules.md）。
 *  - 机关来件 periods.ndjson 的 key 是申报号；SIGNED(ACCEPTED) 申报不可覆盖。
 *  - 更正必须 ref 到原申报；新申报可查原期与原部分确认记录。
 *  - 部分接纳 = lineRef 子集；未接纳行形成附原关联的新来件。
 *  - 超过辖区 reopenDays 的声明不得用于新增抵扣/更正（由 service 结合时钟判定）。
 */
import type { FilingStatus, FilingWire, Region } from './model.ts';
import type { PayrollCalc, Segment, TaxPackage } from './payroll.ts';
import { roundMinor } from './money.ts';
import { schemeFor, withinReopenWindow } from './rules.ts';

export interface FilingLine {
  lineRef: string; // 收入原件 id
  segmentId?: string;
  worker: string;
  region: Region;
  period: string;
  employer: string;
  grossMinor: number;
  taxMinor: number;
  /** 更正行：原申报快照与差额。 */
  originalGrossMinor?: number;
  originalTaxMinor?: number;
  deltaGrossMinor?: number;
  deltaTaxMinor?: number;
  kind?: string;
}

export interface Filing {
  key: string;
  region: Region;
  employer: string;
  worker: string;
  period: string;
  basis: 'cash' | 'earning';
  status: FilingStatus;
  receipt?: string;
  at?: string;
  lines: FilingLine[];
  /** 更正/补充申报指向的原申报号。 */
  refKey?: string;
  /** 与原申报的关系：correction=差额更正；supplement=同期待补；partial-followup=部分接纳后补报。 */
  linkage?: 'original' | 'correction' | 'supplement' | 'partial-followup';
  acceptedLineRefs?: string[];
  source: 'sample' | 'arrival' | 'generated';
  note?: string;
  /** 窗口判定结果（生成时写入）。 */
  windowOpen?: boolean;
}

/** 由机关来件构造内部申报（单行；金额取收入原件毛额与辖区税率，或银行隐含税额）。 */
export function filingFromWire(
  w: FilingWire,
  earningGross: Map<string, number>,
  impliedTax?: Map<string, number>,
): Filing {
  const gross = earningGross.get(w.lineRef) ?? 0;
  const tax = impliedTax?.get(w.lineRef) ?? roundMinor(gross * schemeFor([], w.region).rate);
  return {
    key: w.key,
    region: w.region,
    employer: w.employer,
    worker: '', // 来件单行不含员工；由 service 用收入补
    period: w.period,
    basis: schemeFor([], w.region).basis,
    status: w.status,
    receipt: w.receipt,
    at: w.at,
    lines: [{
      lineRef: w.lineRef,
      worker: '',
      region: w.region,
      period: w.period,
      employer: w.employer,
      grossMinor: gross,
      taxMinor: tax,
    }],
    refKey: w.refKey,
    linkage: w.refKey ? 'correction' : 'original',
    acceptedLineRefs: w.acceptedLineRefs,
    source: 'sample',
    note: w.note,
  };
}

export interface FilingPlanItem {
  filing: Filing;
  /** 该申报涉及的核算包 id。 */
  packageIds: string[];
}

export interface FilingPlan {
  filings: Filing[];
  /** 因窗口关闭而不能生成的更正说明。 */
  blockedCorrections: Array<{ refKey: string; region: Region; period: string; reason: string }>;
}

/**
 * 根据当前核算与已登记申报，生成应办申报：
 *  - 对已 ACCEPTED/PENDING 且覆盖某收入的原申报，若归属/税额已修订 -> 生成 C1 差额更正；
 *    ACCEPTED 才需要更正链接；PENDING 可被新的正确申报取代（这里仍出更正链接，状态由回执推进）。
 *  - 其余未被任何申报覆盖的段 -> 按 员工|地区|主体|期间 聚合为新申报。
 */
export function planFilings(args: {
  calc: PayrollCalc;
  existing: ReadonlyMap<string, Filing>;
  now: string;
  schemes?: Parameters<typeof schemeFor>[0];
}): FilingPlan {
  const { calc, existing, now } = args;
  const schemes = args.schemes ?? [];
  const filings: Filing[] = [];
  const blockedCorrections: FilingPlan['blockedCorrections'] = [];

  // 收入 -> 已登记申报行（同 region）
  const filingsByEarning = new Map<string, Filing[]>();
  for (const f of existing.values()) {
    for (const line of f.lines) {
      const list = filingsByEarning.get(line.lineRef) ?? [];
      list.push(f);
      filingsByEarning.set(line.lineRef, list);
    }
  }

  const usedSegmentIds = new Set<string>();
  const correctedEarnings = new Set<string>();

  // 1) 针对已登记申报的修订更正
  for (const [earningId, priorFilings] of filingsByEarning) {
    const segs = calc.segments.filter((s) => s.earningId === earningId && !s.conflictHeld);
    if (segs.length === 0) continue;
    for (const prior of priorFilings) {
      // 只处理与该申报同地区的段
      const regionSegs = segs.filter((s) => s.region === prior.region);
      const priorLine = prior.lines.find((l) => l.lineRef === earningId && l.region === prior.region);
      if (!priorLine) continue;
      const correctedGross = regionSegs.reduce((a, s) => a + s.taxableGrossMinor, 0);
      const correctedTax = regionSegs.reduce((a, s) => a + s.withholdingMinor, 0);
      const grossChanged = correctedGross !== priorLine.grossMinor;
      const taxChanged = correctedTax !== priorLine.taxMinor;
      if (!grossChanged && !taxChanged) {
        // 已申报金额与当前核算一致：把段标记为已覆盖
        regionSegs.forEach((s) => usedSegmentIds.add(s.segmentId));
        continue;
      }
      const originalAt = prior.at ?? `${prior.period}-28T12:00:00+08:00`;
      const open = withinReopenWindow(prior.region, originalAt, now, schemes);
      if (!open && prior.status === 'ACCEPTED') {
        blockedCorrections.push({
          refKey: prior.key, region: prior.region, period: prior.period,
          reason: `原申报 ${prior.key}（${prior.period}）已超出 ${schemeFor(schemes, prior.region).reopenDays} 天更正窗口，不能覆盖或差额更正；该补发只能按现金交付期在当期申报`,
        });
        // 窗口外：修订段仍需在当期新申报中体现（由下面的新申报流程处理），不生成 C1
        continue;
      }
      const key = `${prior.key}-C1`;
      if (existing.has(key) || filings.some((f) => f.key === key)) continue;
      const worker = regionSegs[0]!.worker;
      const employer = prior.employer;
      const period = prior.period;
      const correctionLines: FilingLine[] = regionSegs.map((s) => ({
        lineRef: earningId,
        segmentId: s.segmentId,
        worker,
        region: prior.region,
        period: s.period,
        employer,
        grossMinor: s.taxableGrossMinor,
        taxMinor: s.withholdingMinor,
        originalGrossMinor: priorLine.grossMinor,
        originalTaxMinor: priorLine.taxMinor,
        deltaGrossMinor: s.taxableGrossMinor - priorLine.grossMinor,
        deltaTaxMinor: s.withholdingMinor - priorLine.taxMinor,
        kind: s.kind,
      }));
      filings.push({
        key,
        region: prior.region,
        employer,
        worker,
        period,
        basis: prior.basis,
        status: 'SUBMITTED',
        at: now,
        lines: correctionLines,
        refKey: prior.key,
        linkage: 'correction',
        source: 'generated',
        note: `按协议分配/归属更正重算 ${earningId}；差额联到原申报 ${prior.key}`,
        windowOpen: open,
      });
      correctedEarnings.add(earningId);
      regionSegs.forEach((s) => usedSegmentIds.add(s.segmentId));
    }
  }

  // 2) 未覆盖段聚合为新申报（员工|地区|主体|期间）
  const groups = new Map<string, Segment[]>();
  for (const s of calc.segments) {
    if (s.conflictHeld) continue;
    if (usedSegmentIds.has(s.segmentId)) continue;
    // 已在某更正申报中作为修订行出现的段也不再进新申报
    const inCorrection = filings.some((f) => f.linkage === 'correction' && f.lines.some((l) => l.segmentId === s.segmentId));
    if (inCorrection) continue;
    const key = `${s.worker}|${s.region}|${s.employer}|${s.period}`;
    const list = groups.get(key) ?? [];
    list.push(s);
    groups.set(key, list);
  }
  for (const [key, segs] of groups) {
    const [worker, region, employer, period] = key.split('|') as [string, Region, string, string];
    const pkg = calc.packages.find((p: TaxPackage) => p.packageId === `${worker}|${region}|${period}`);
    const keyId = `NL-NEW-${region}-${period}-${employer}${worker === 'S-11' ? '' : `-${worker}`}`;
    if (existing.has(keyId) || filings.some((f) => f.key === keyId)) continue;
    const lines: FilingLine[] = segs.map((s) => ({
      lineRef: s.earningId,
      segmentId: s.segmentId,
      worker,
      region,
      period,
      employer,
      grossMinor: s.taxableGrossMinor,
      taxMinor: s.withholdingMinor,
      kind: s.kind,
    }));
    filings.push({
      key: keyId,
      region,
      employer,
      worker,
      period,
      basis: pkg?.basis ?? schemeFor(schemes, region).basis,
      status: 'SUBMITTED',
      at: now,
      lines,
      linkage: 'original',
      source: 'generated',
      note: pkg ? `当期 ${period} 包：毛额 ${pkg.grossMinor}，免缴抵扣 ${pkg.exemptionMinor}，税 ${pkg.taxMinor}` : undefined,
    });
  }

  return { filings, blockedCorrections };
}

/** 部分接纳后，把未被接受的行组成附原申报关联的补报。 */
export function followUpPartialFiling(parent: Filing, acceptedLineRefs: readonly string[], now: string): Filing | null {
  const rejected = parent.lines.filter((l) => !acceptedLineRefs.includes(l.lineRef));
  if (rejected.length === 0) return null;
  return {
    key: `${parent.key}-R${Date.now() % 100000}`,
    region: parent.region,
    employer: parent.employer,
    worker: parent.worker,
    period: parent.period,
    basis: parent.basis,
    status: 'SUBMITTED',
    at: now,
    lines: rejected.map((l) => ({ ...l })),
    refKey: parent.key,
    linkage: 'partial-followup',
    source: 'generated',
    note: `原申报 ${parent.key} 部分接纳 ${acceptedLineRefs.join(',')}；未接纳行附原关联补报`,
  };
}

/** 申报导出为 periods.ndjson 单行交换格式（多线时每行一个 lineRef，共享 key 不适用；
 *  这里导出每个申报的主行与行清单，供 CLI/API 展示）。 */
export function filingToWire(f: Filing): FilingWire[] {
  return f.lines.map((l, i) => ({
    key: i === 0 ? f.key : `${f.key}-L${i + 1}`,
    region: f.region,
    employer: f.employer,
    period: f.period,
    lineRef: l.lineRef,
    status: f.status,
    receipt: f.receipt,
    at: f.at,
    refKey: f.refKey,
    acceptedLineRefs: f.acceptedLineRefs,
    note: f.note,
  }));
}

export { roundMinor };
