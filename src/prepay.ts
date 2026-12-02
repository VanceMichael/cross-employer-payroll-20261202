/**
 * 前置预付抵扣（rules.md 第 3 段）。
 * 预付可在后续所属包抵扣，但仅限原应付与同主体；跨主体必须有有效交接声明
 * （声明号须出现在共享额度台账回执中，如 D-9）。无法证明的跨主体预付不得抵扣，
 * 并明确说明缺什么凭据。
 */
import type { Prepayment, Region } from './model.ts';
import { splitWithRemainder } from './money.ts';

export interface OffsetTarget {
  /** 批次内的工资指令标识（通常为 segmentId）。 */
  instructionId: string;
  worker: string;
  employer: string;
  region: Region;
  /** 抵扣前该指令净款（分）。 */
  netMinor: number;
}

export interface PrepaymentOffsetResult {
  prepaymentId: string;
  worker: string;
  appliedMinor: number;
  /** instructionId -> 实际抵扣额。 */
  allocations: Record<string, number>;
  crossEntity: boolean;
  allowed: boolean;
  reason: string;
  missingEvidence?: string;
}

export interface OffsetPlan {
  /** instructionId -> 总抵扣额。 */
  offsetsByInstruction: Map<string, number>;
  results: PrepaymentOffsetResult[];
  /** 抵扣后指令净款。 */
  netAfterOffset: Map<string, number>;
}

/**
 * 把一批预付分配到批次指令上。
 * @param handoverReceipts 已生效交接声明/回执号集合（如 D-9）。
 */
export function planPrepaymentOffsets(
  prepayments: readonly Prepayment[],
  targets: readonly OffsetTarget[],
  handoverReceipts: ReadonlySet<string>,
): OffsetPlan {
  const offsetsByInstruction = new Map<string, number>();
  const results: PrepaymentOffsetResult[] = [];

  for (const p of prepayments) {
    const targetEmployer = p.targetEmployer ?? p.employer;
    const sameEntityTargets = targets.filter((t) => t.worker === p.worker && t.employer === targetEmployer);
    const crossEntity = targetEmployer !== p.employer;
    const crossAllowed = crossEntity && !!p.handoverRef && handoverReceipts.has(p.handoverRef);

    let candidateTargets = sameEntityTargets;
    let allowed = sameEntityTargets.length > 0;
    let reason = '';
    let missingEvidence: string | undefined;

    if (crossEntity) {
      candidateTargets = sameEntityTargets;
      if (crossAllowed) {
        allowed = candidateTargets.length > 0;
        reason = `跨主体预付 ${p.id} 由 ${p.employer} 出资，凭交接声明 ${p.handoverRef} 在 ${targetEmployer} 批次抵扣`;
        if (candidateTargets.length === 0) {
          allowed = false;
          missingEvidence = `目标主体 ${targetEmployer} 下没有员工 ${p.worker} 的可抵扣指令`;
        }
      } else {
        allowed = false;
        reason = `跨主体预付 ${p.id}（${p.employer} -> ${targetEmployer}）缺少有效交接声明`;
        missingEvidence = `需要被双方认可的交接声明/回执（handoverRef），且该回执须在共享额度台账中登记（当前 handoverRef=${p.handoverRef ?? '无'}）`;
      }
    } else if (sameEntityTargets.length > 0) {
      reason = `同主体 ${p.employer} 后续所属包内抵扣`;
    } else {
      allowed = false;
      reason = `预付 ${p.id} 的员工 ${p.worker} 在 ${targetEmployer} 批次没有可抵扣的应付指令`;
      missingEvidence = '核对预付对应的员工、用工主体与所属包';
    }

    if (!allowed) {
      results.push({
        prepaymentId: p.id, worker: p.worker, appliedMinor: 0, allocations: {},
        crossEntity, allowed: false, reason, missingEvidence,
      });
      continue;
    }

    // 按指令净款比例分配预付，末项取余数；抵扣总额不超过候选指令净款合计。
    const capacity = candidateTargets.reduce((a, t) => a + Math.max(0, t.netMinor - (offsetsByInstruction.get(t.instructionId) ?? 0)), 0);
    const applyTotal = Math.min(p.amountMinor, capacity);
    const netValues = candidateTargets.map((t) => Math.max(0, t.netMinor - (offsetsByInstruction.get(t.instructionId) ?? 0)));
    const parts = splitWithRemainder(applyTotal, netValues.map((v) => Math.max(1, v)));
    const allocations: Record<string, number> = {};
    candidateTargets.forEach((t, i) => {
      const amt = Math.min(parts[i]!, netValues[i]!);
      allocations[t.instructionId] = (allocations[t.instructionId] ?? 0) + amt;
      offsetsByInstruction.set(t.instructionId, (offsetsByInstruction.get(t.instructionId) ?? 0) + amt);
    });
    results.push({
      prepaymentId: p.id, worker: p.worker, appliedMinor: Object.values(allocations).reduce((a, b) => a + b, 0),
      allocations, crossEntity, allowed: true, reason,
    });
  }

  const netAfterOffset = new Map<string, number>();
  for (const t of targets) {
    const off = offsetsByInstruction.get(t.instructionId) ?? 0;
    netAfterOffset.set(t.instructionId, Math.max(0, t.netMinor - off));
  }
  return { offsetsByInstruction, results, netAfterOffset };
}
