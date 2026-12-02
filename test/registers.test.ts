import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (file: string) => readFileSync(new URL('../samples/' + file, import.meta.url), 'utf8').trim();
const sources = JSON.parse(read('people.json'));
const earnings = read('earnings.ndjson').split('\n').map(line => JSON.parse(line));

test('收入原件指向实际人员、任职和收入日期', () => {
  const kinds = new Set<string>();
  for (const entry of earnings) {
    const job = sources.assignment.find((item: any) => item.id === entry.assignment);
    assert(job && job.worker === entry.worker && job.from <= entry.workDay && entry.workDay < job.to);
    assert(sources.people.some((item: any) => item.id === entry.worker));
    kinds.add(entry.kind);
  }
  assert(kinds.size > 2);
});

test('银行、申报和两地待遇均有独立引用', () => {
  const keys = new Set(earnings.map(entry => entry.id));
  const bank = read('bank.csv').split('\n').slice(1).map(line => line.split(','));
  assert(bank.every(row => keys.has(row[3])));
  const reports = read('periods.ndjson').split('\n').map(line => JSON.parse(line));
  assert(reports.every((row: any) => keys.has(row.lineRef) && sources.schemes.some((scheme: any) => scheme.region === row.region)));
  assert(sources.allowance.every((row: any) => row.acceptedMinor < row.transferRequestedMinor));
});

test('待遇缴费和移交回执引用同一笔原始合格收入', () => {
  const rows = read('contributions.ndjson').split('\n').map(line => JSON.parse(line));
  assert(rows.every((row: any) => earnings.some(item => item.id === row.income && item.worker === row.employee)));
  for (const row of rows.filter((r: any) => r.transferFrom)) {
    const source = rows.find((item: any) => item.receipt === row.transferFrom);
    assert(source && source.income === row.income && source.postedMinor > 0 && source.region !== row.region);
  }
});
