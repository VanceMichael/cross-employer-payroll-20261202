/**
 * 金额基础：合成货币 XLC，所有金额以「分」(minor) 的整数入账。
 * 合同要求所有扣缴金额四舍五入到分；中间份额允许出现小数分，
 * 但落账（税、缴费、批次金额）一律使用整数分。
 */

/** 四舍五入到整数分（正数场景即 Math.round；对负数做对称处理）。 */
export function roundMinor(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error(`非法金额: ${String(value)}`);
  }
  return Math.sign(value) * Math.round(Math.abs(value));
}

/** 按比例切分一个整数总量：各项先四舍五入取整，末项拿余数，保证合计守恒。 */
export function splitWithRemainder(total: number, shares: readonly number[]): number[] {
  if (shares.length === 0) return [];
  const sumShares = shares.reduce((a, b) => a + b, 0);
  if (sumShares <= 0) throw new Error('分配比例之和必须为正');
  const result: number[] = [];
  let allocated = 0;
  for (let i = 0; i < shares.length - 1; i++) {
    const quota = roundMinor((total * shares[i]!) / sumShares);
    result.push(quota);
    allocated += quota;
  }
  result.push(total - allocated); // 末项给余数
  return result;
}

/** 金额（分）格式化为 XLC 元文本，例如 15712 -> "157.12"。 */
export function formatXlc(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(minor));
  const yuan = Math.floor(abs / 100);
  const cents = abs % 100;
  return `${sign}${yuan}.${String(cents).padStart(2, '0')}`;
}

/** 把 "22" / "22.5" XLC 元的下限换算成分。 */
export function yuanToMinor(yuan: number): number {
  return roundMinor(yuan * 100);
}

export function sumMinor(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

/** 把按小时给的单价（分/小时）与分钟数换算为总分（可能小数，由调用方取整）。 */
export function minutesToGross(minutes: number, rateHourlyMinor: number): number {
  return (minutes / 60) * rateHourlyMinor;
}
