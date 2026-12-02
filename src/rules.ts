/**
 * 辖区合成规则（contracts/rules.md）的可执行版本。
 *  - ZL 钟岭：现金交付所在月为申报期；财年自 1 月 1 日；税率 13%；dueDays 10；reopenDays 75。
 *  - TC 同川：工作实际发生期间为申报期；财年自 4 月 1 日；税率 18%；dueDays 14；reopenDays 92。
 *  - 扣缴一律四舍五入到分；基数 = 当期可归属应税毛额 − 本地已确认可用免缴额，下限 0。
 *  - SUP-A：ZL 最低 22 XLC/小时、员工缴 5%；TC 最低 24 XLC/小时、员工缴 6%。
 */
import type { Region, Scheme } from './model.ts';
import { roundMinor } from './money.ts';

export const REGIONS: readonly Region[] = ['ZL', 'TC'];

export const SCHEME_DEFAULTS: Record<Region, Scheme> = {
  ZL: {
    region: 'ZL',
    basis: 'cash',
    rate: 0.13,
    dueDays: 10,
    reopenDays: 75,
    supMinHourlyXlc: 22,
    supEmployeeRate: 0.05,
  },
  TC: {
    region: 'TC',
    basis: 'earning',
    rate: 0.18,
    dueDays: 14,
    reopenDays: 92,
    supMinHourlyXlc: 24,
    supEmployeeRate: 0.06,
  },
};

/** 合同写明的 SUP-A 合格基数范围：佣金计 ZL，照护待遇不计。 */
export const SUP_QUALIFIED_KINDS: Record<Region, ReadonlySet<string>> = {
  ZL: new Set(['clock', 'commission', 'backpay', 'supplement']),
  TC: new Set(['clock', 'backpay', 'supplement']),
};

/** 哪些收入种类参与月度所得税预扣（合成规则中全部应税，免缴额度另行抵扣）。 */
export const TAXABLE_KINDS: ReadonlySet<string> = new Set([
  'clock',
  'commission',
  'careAllowance',
  'backpay',
  'supplement',
  'allowance',
]);

export function schemeFor(schemes: readonly Scheme[], region: Region): Scheme {
  const loaded = schemes.find((s) => s.region === region);
  const d = SCHEME_DEFAULTS[region];
  if (!loaded) return d;
  // samples/people.json 的来件速率可能是字符串且不含 SUP 参数；与合成规则默认合并并数值化。
  return {
    ...d,
    ...loaded,
    rate: Number(loaded.rate ?? d.rate),
    dueDays: Number(loaded.dueDays ?? d.dueDays),
    reopenDays: Number(loaded.reopenDays ?? d.reopenDays),
    supMinHourlyXlc: loaded.supMinHourlyXlc ?? d.supMinHourlyXlc,
    supEmployeeRate: loaded.supEmployeeRate ?? d.supEmployeeRate,
  };
}

/** YYYY-MM-DD -> YYYY-MM */
export function monthKey(date: string): string {
  return date.slice(0, 7);
}

export function parseDate(date: string): Date {
  // 接受 YYYY-MM-DD 或 ISO 时间；统一按本地日期分量构造，避免时区漂移。
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const [y, m, d] = date.split('-').map(Number) as [number, number, number];
    return new Date(Date.UTC(y, m - 1, d));
  }
  return new Date(date);
}

/** 带时区偏移的 ISO 时间取其「当地日期」（合成来件均为 +08:00）。 */
export function localDateOf(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}/.test(iso) && iso.length === 10) return iso;
  const d = new Date(iso);
  // 来件时间戳均带 +08:00；用固定偏移还原当地日历日。
  const offsetMin = -d.getTimezoneOffset();
  const local = new Date(d.getTime() + offsetMin * 60000);
  return local.toISOString().slice(0, 10);
}

export function addDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

export function daysBetween(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

/** 辖区财年键：ZL 日历年；TC 4 月起。返回如 2027（覆盖 2027-04..2028-03）。 */
export function fiscalYear(region: Region, date: string | Date): number {
  const d = typeof date === 'string' ? parseDate(localDateOf(date)) : date;
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  if (region === 'ZL') return y;
  return m >= 4 ? y : y - 1;
}

/** 区间左闭右开判定：from <= day < to。 */
export function inHalfOpen(day: string, from: string, to: string): boolean {
  return from <= day && day < to;
}

/** 申报是否仍在合成更正窗口内（自原申报/原期签收日起 reopenDays）。 */
export function withinReopenWindow(
  region: Region,
  originalAt: string | Date,
  now: string | Date,
  schemes: readonly Scheme[] = [],
): boolean {
  const scheme = schemeFor(schemes, region);
  const start = typeof originalAt === 'string' ? parseDate(originalAt) : originalAt;
  const end = typeof now === 'string' ? parseDate(now) : now;
  return daysBetween(start, end) <= scheme.reopenDays;
}

/** 申报到期日：期末（period 月最后一天）+ dueDays。 */
export function dueDateForPeriod(region: Region, period: string, schemes: readonly Scheme[] = []): Date {
  const scheme = schemeFor(schemes, region);
  const [y, m] = period.split('-').map(Number) as [number, number];
  const monthEnd = new Date(Date.UTC(y, m, 0)); // 下个月第 0 天 = 本月最后一天
  return addDays(monthEnd, scheme.dueDays);
}

/** 月度预扣：基数 = max(0, 毛额 - 本地可用免缴额)；税额四舍五入到分。 */
export function withholding(grossMinor: number, exemptionMinor: number, rate: number): number {
  const base = Math.max(0, grossMinor - Math.max(0, exemptionMinor));
  return roundMinor(base * rate);
}

/** SUP-A 每小时最低补足：若分配份额的小时工资低于地区下限，补到下限（进位到分）。 */
export function minimumTopUp(
  minutes: number,
  grossMinor: number,
  region: Region,
  schemes: readonly Scheme[] = [],
): number {
  const scheme = schemeFor(schemes, region);
  const minHourlyMinor = roundMinor((scheme.supMinHourlyXlc ?? 0) * 100);
  if (minutes <= 0 || minHourlyMinor <= 0) return 0;
  const floorGross = roundMinor((minutes / 60) * minHourlyMinor);
  return Math.max(0, floorGross - grossMinor);
}

/** SUP-A 员工缴费 = 核定合格基数 × 地区缴费比例，四舍五入到分。 */
export function supEmployeeContribution(
  qualifiedBaseMinor: number,
  region: Region,
  schemes: readonly Scheme[] = [],
): number {
  const scheme = schemeFor(schemes, region);
  return roundMinor(qualifiedBaseMinor * (scheme.supEmployeeRate ?? 0));
}

/** 把包级税额按毛额占比分摊到各工资行；各行四舍五入，末行拿尾差，保证合计一致。 */
export function allocateTaxToLines(
  lineGross: readonly number[],
  totalTax: number,
): number[] {
  const totalGross = lineGross.reduce((a, b) => a + b, 0);
  if (totalGross <= 0) return lineGross.map(() => 0);
  const out: number[] = [];
  let used = 0;
  for (let i = 0; i < lineGross.length - 1; i++) {
    const tax = roundMinor((totalTax * lineGross[i]!) / totalGross);
    out.push(tax);
    used += tax;
  }
  out.push(Math.max(0, totalTax - used));
  return out;
}

/** 时间区间重合分钟数（区间为当日分钟数，半开 [start,end)）。 */
export function overlapMinutes(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}
