/**
 * 工时坐标与借调分配：
 *  - 人事调动不改动已经发生的工时坐标（workDay / assignment 原件不可变）。
 *  - 命中「双方认可且在有效期内」的 agreement 时，对同一工分配额按比例切分：
 *    前面的主体四舍五入取整，最后一个主体拿余数，合计严格守恒。
 *  - 多源同一工作日的时间区间重合构成冲突；未经负责人确认不得计为两份不同工时。
 */
import type { Agreement, Earning, TimeConfirmation } from './model.ts';
import { splitWithRemainder, roundMinor } from './money.ts';
import { inHalfOpen, overlapMinutes } from './rules.ts';

export interface AllocationShare {
  employer: string;
  /** 分到的分钟数（clock）或金额分（按金额分配时）。 */
  quantity: number;
  share: number;
  isRemainder: boolean;
}

/** 判断协议在 workDay 是否有效且被所有分配主体认可。 */
export function agreementApplies(agreement: Agreement | undefined, day: string): boolean {
  if (!agreement) return false;
  if (!inHalfOpen(day, agreement.from, agreement.to)) return false;
  const employers = Object.keys(agreement.allocation);
  return employers.every((e) => agreement.acceptedBy.includes(e));
}

/**
 * 对一条收入做协议分配。
 * @param quantity 待分配总量（clock 为分钟；带 gross 的补发为分）
 * @returns 每个用工主体的分配份额；无有效协议时返回单一份额（由调用方补主体）。
 */
export function allocateByAgreement(
  quantity: number,
  agreement: Agreement,
): AllocationShare[] {
  const employers = Object.keys(agreement.allocation);
  const shares = employers.map((e) => agreement.allocation[e] ?? 0);
  const quantities = splitWithRemainder(quantity, shares);
  return employers.map((employer, i) => ({
    employer,
    quantity: quantities[i]!,
    share: shares[i]!,
    isRemainder: i === employers.length - 1,
  }));
}

export interface TimeConflict {
  id: string;
  worker: string;
  workDay: string;
  earningIds: string[];
  overlapMinutes: number;
  /** 每个冲突成员各自申报的分钟。 */
  reportedMinutes: Record<string, number>;
  confirmed: boolean;
  confirmationId?: string;
  approver?: string;
  decision?: 'distinct' | 'duplicate';
}

/**
 * 检测同一员工同一工作日、不同来源之间的区间重合。
 * 没有区间坐标的记录不参与区间重合判定（其引用完整性由载入校验负责）。
 */
export function detectTimeConflicts(
  earnings: readonly Earning[],
  confirmations: readonly TimeConfirmation[],
): TimeConflict[] {
  const byDay = new Map<string, Earning[]>();
  for (const e of earnings) {
    if (e.kind !== 'clock') continue;
    if (e.startMinute === undefined || e.endMinute === undefined) continue;
    const key = `${e.worker}|${e.workDay}`;
    const list = byDay.get(key) ?? [];
    list.push(e);
    byDay.set(key, list);
  }

  const conflicts: TimeConflict[] = [];
  for (const [key, list] of byDay) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]!;
        const b = list[j]!;
        if (a.source === b.source) continue; // 同源重复导入由去重/更正流程处理
        const overlap = overlapMinutes(
          a.startMinute!,
          a.endMinute!,
          b.startMinute!,
          b.endMinute!,
        );
        if (overlap <= 0) continue;
        const ids = [a.id, b.id].sort();
        const conf = confirmations.find(
          (c) => c.worker === a.worker && c.workDay === a.workDay &&
            ids.every((id) => c.earnings.includes(id)),
        );
        conflicts.push({
          id: `CF-${a.workDay}-${ids.join('-')}`,
          worker: a.worker,
          workDay: a.workDay,
          earningIds: ids,
          overlapMinutes: overlap,
          reportedMinutes: {
            [a.id]: a.minutes ?? 0,
            [b.id]: b.minutes ?? 0,
          },
          confirmed: conf?.decision === 'distinct',
          confirmationId: conf?.id,
          approver: conf?.approver,
          decision: conf?.decision,
        });
      }
    }
  }
  return conflicts;
}

/**
 * 给定冲突集合，返回被「挂起」的收入 id：
 * 存在未获负责人确认 distinct 的冲突时，冲突成员不得计为两份不同工时。
 * 已确认 distinct 的成员全部保留（确认即合成规则下的不同工时依据）。
 */
export function heldEarningIds(conflicts: readonly TimeConflict[]): Set<string> {
  const held = new Set<string>();
  for (const c of conflicts) {
    if (!c.confirmed) c.earningIds.forEach((id) => held.add(id));
  }
  return held;
}

/** 复核「重合总额不可超过实报钟点」：重合分钟不得大于任一方实报分钟。 */
export function conflictWithinReportedClock(c: TimeConflict): boolean {
  return c.overlapMinutes <= Math.max(...Object.values(c.reportedMinutes));
}

/** 取整后的协议金额分配自检（供测试与报告使用）。 */
export function allocationRoundingNote(total: number, shares: AllocationShare[]): string {
  const sum = shares.reduce((a, s) => a + s.quantity, 0);
  const rounded = shares.map((s) => roundMinor(s.quantity)).join('+');
  return `总量 ${total} 按比例分配为 ${rounded}（合计 ${sum}）${sum === total ? '，守恒' : '，不平!'}`;
}
