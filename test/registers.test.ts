import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (file: string) => readFileSync(new URL('../samples/' + file, import.meta.url), 'utf8').trim();
const sources = JSON.parse(read('people.json'));
const earnings = read('earnings.ndjson').split('\n').map(line => JSON.parse(line));

test('收入原件指向实际人员、任职和收入日期', () => {
  const kinds = new Set<string>();
  for (const entry of earnings) {
    const job = sources.assignment.find(item => item.id === entry.assignment);
    assert(job && job.worker === entry.worker && job.from <= entry.workDay && entry.workDay < job.to);
    assert(sources.people.some(item => item.id === entry.worker));
    kinds.add(entry.kind);
  }
  assert(kinds.size > 2);
});

test('银行、申报和两地待遇均有独立引用', () => {
  const keys = new Set(earnings.map(entry => entry.id));
  const bank = read('bank.csv').split('\n').slice(1).map(line => line.split(','));
  assert(bank.every(row => keys.has(row[3])));
  const reports = read('periods.ndjson').split('\n').map(line => JSON.parse(line));
  assert(reports.every(row => keys.has(row.lineRef) && sources.schemes.some(scheme => scheme.region === row.region)));
  assert(sources.allowance.every(row => row.acceptedMinor < row.transferRequestedMinor));
});
