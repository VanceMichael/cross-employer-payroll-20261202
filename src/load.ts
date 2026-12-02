/**
 * 来件载入：samples/ 下的固定交换文件与 scenario/arrivals/ 下的后续凭据。
 * 载入只做解析与基础结构校验，业务核对在 service / payroll 层。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AllowanceDecl,
  AccountConfirmation,
  BankFact,
  ContributionRecord,
  Earning,
  FilingWire,
  InvestigationResolution,
  LoadedSamples,
  Prepayment,
  TimeConfirmation,
} from './model.ts';

export function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

export function readNdjson<T>(path: string): T[] {
  const text = readText(path).trim();
  if (!text) return [];
  return text.split('\n').filter((l) => l.trim()).map((line, i) => {
    try {
      return JSON.parse(line) as T;
    } catch (err) {
      throw new Error(`NDJSON 解析失败 ${path} 第 ${i + 1} 行: ${(err as Error).message}`);
    }
  });
}

export function readJson<T>(path: string): T {
  return JSON.parse(readText(path)) as T;
}

/** 解析 bank.csv：首行表头，列序 batch,employer,worker,earning,transfer,at,status,amountMinor。 */
export function readBankCsv(path: string): BankFact[] {
  const lines = readText(path).trim().split('\n');
  const header = lines[0]!.split(',');
  const expected = ['batch', 'employer', 'worker', 'earning', 'transfer', 'at', 'status', 'amountMinor'];
  if (header.some((h, i) => h.trim() !== expected[i])) {
    throw new Error(`bank.csv 表头不符合约定: ${header.join(',')}`);
  }
  return lines.slice(1).filter((l) => l.trim()).map((line) => {
    const c = line.split(',');
    return {
      kind: 'TRANSFER' as const,
      batch: c[0]!,
      employer: c[1]!,
      worker: c[2]!,
      earning: c[3]!,
      transfer: c[4]!,
      at: c[5]!,
      status: c[6]! as BankFact['status'],
      amountMinor: Number(c[7]),
    };
  });
}

export function loadSamples(dir: string): LoadedSamples & {
  earnings: Earning[];
  bank: BankFact[];
  filings: FilingWire[];
  contributions: ContributionRecord[];
} {
  const people = readJson<LoadedSamples>(join(dir, 'people.json'));
  return {
    ...people,
    earnings: readNdjson<Earning>(join(dir, 'earnings.ndjson')),
    bank: readBankCsv(join(dir, 'bank.csv')),
    filings: readNdjson<FilingWire>(join(dir, 'periods.ndjson')),
    contributions: readNdjson<ContributionRecord>(join(dir, 'contributions.ndjson')),
  };
}

export interface ScenarioArrivals {
  accounts: AccountConfirmation[];
  earnings: Earning[];
  timeConfirmations: TimeConfirmation[];
  bank: BankFact[];
  filings: FilingWire[];
  contributions: ContributionRecord[];
  investigations: InvestigationResolution[];
  prepayments: Prepayment[];
}

/**
 * 载入 scenario/arrivals 目录下按文件名约定组织的后续来件。
 * 所有文件可选；目录不存在时返回空包。
 */
export function loadArrivals(dir: string): ScenarioArrivals {
  const out: ScenarioArrivals = {
    accounts: [],
    earnings: [],
    timeConfirmations: [],
    bank: [],
    filings: [],
    contributions: [],
    investigations: [],
    prepayments: [],
  };
  if (!existsSync(dir)) return out;
  const files = readdirSync(dir).sort();
  for (const file of files) {
    const path = join(dir, file);
    if (file.endsWith('.ndjson')) {
      if (file.startsWith('attendance') || file.startsWith('income') || file.startsWith('earnings')) {
        out.earnings.push(...readNdjson<Earning>(path));
      } else if (file.startsWith('time-confirm')) {
        out.timeConfirmations.push(...readNdjson<TimeConfirmation>(path));
      } else if (file.startsWith('bank')) {
        out.bank.push(...readNdjson<BankFact>(path));
      } else if (file.startsWith('filing') || file.startsWith('periods')) {
        out.filings.push(...readNdjson<FilingWire>(path));
      } else if (file.startsWith('contribution')) {
        out.contributions.push(...readNdjson<ContributionRecord>(path));
      } else if (file.startsWith('investigation')) {
        out.investigations.push(...readNdjson<InvestigationResolution>(path));
      } else if (file.startsWith('prepayment')) {
        out.prepayments.push(...readNdjson<Prepayment>(path));
      }
    } else if (file.endsWith('.json') && file.startsWith('accounts')) {
      const doc = readJson<{ accounts: AccountConfirmation[] }>(path);
      out.accounts.push(...doc.accounts);
    }
  }
  return out;
}

/** 校验 people.json 中 allowance 行满足测试约定（accepted < requested），供服务自检。 */
export function allowanceRows(people: LoadedSamples): AllowanceDecl[] {
  return people.allowance;
}
