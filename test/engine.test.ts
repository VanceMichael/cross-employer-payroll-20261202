import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { join, dirname } from 'node:path';
import { readJson } from '../src/load.ts';
import type { LoadedSamples } from '../src/model.ts';
import { roundMinor, splitWithRemainder, formatXlc } from '../src/money.ts';
import {
  schemeFor,
  withholding,
  minimumTopUp,
  supEmployeeContribution,
  allocateTaxToLines,
  withinReopenWindow,
  overlapMinutes,
  fiscalYear,
} from '../src/rules.ts';
import { allocateByAgreement, detectTimeConflicts, heldEarningIds } from '../src/allocate.ts';
import { buildQuotaLedger, planExemption, regionPool } from '../src/quota.ts';
import { planPrepaymentOffsets } from '../src/prepay.ts';
import { calculatePayroll } from '../src/payroll.ts';

const samplesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'samples');
const master = readJson<LoadedSamples>(join(samplesDir, 'people.json'));
const j19 = master.agreements.find((a) => a.agreement === 'J-19')!;

test('金额四舍五入到分与末项余数分配守恒', () => {
  assert.equal(roundMinor(2347.8), 2348);
  assert.equal(roundMinor(2347.2), 2347);
  assert.deepEqual(splitWithRemainder(420, [0.35, 0.65]), [147, 273]);
  assert.deepEqual(splitWithRemainder(480, [0.35, 0.65]), [168, 312]);
  const parts = splitWithRemainder(1000, [1, 1, 1]);
  assert.equal(parts.reduce((a, b) => a + b, 0), 1000);
  assert.deepEqual(parts, [333, 333, 334]);
  assert.equal(formatXlc(15712), '157.12');
});

test('J-19 借调分配：TS-44/TS-49 的分钟与金额份额', () => {
  const s44 = allocateByAgreement(420, j19);
  assert.deepEqual(s44.map((s) => s.quantity), [147, 273]);
  assert.equal(s44[0]!.employer, 'Lumen');
  assert.equal(s44[1]!.employer, 'Trails');
  assert.equal(s44[1]!.isRemainder, true);
  const g44 = [
    Math.round((147 / 60) * 2580),
    Math.round((273 / 60) * 2580),
  ];
  assert.deepEqual(g44, [6321, 11739]);
  assert.equal(g44[0]! + g44[1]!, 18060);

  const s49 = allocateByAgreement(480, j19);
  assert.deepEqual(s49.map((s) => s.quantity), [168, 312]);
  assert.deepEqual([Math.round((168 / 60) * 2680), Math.round((312 / 60) * 2680)], [7504, 13936]);
});

test('辖区规则合并样本参数并数值化速率', () => {
  const zl = schemeFor(master.schemes, 'ZL');
  const tc = schemeFor(master.schemes, 'TC');
  assert.equal(zl.rate, 0.13);
  assert.equal(tc.rate, 0.18);
  assert.equal(typeof zl.rate, 'number');
  assert.equal(zl.supMinHourlyXlc, 22);
  assert.equal(tc.supMinHourlyXlc, 24);
  assert.equal(zl.supEmployeeRate, 0.05);
  assert.equal(tc.supEmployeeRate, 0.06);
  assert.equal(zl.reopenDays, 75);
  assert.equal(tc.reopenDays, 92);
});

test('月度预扣：基数减免缴额下限为零，税额四舍五入', () => {
  assert.equal(withholding(18060, 0, 0.13), 2348); // 与 BK-02 净额 15712 互证
  assert.equal(withholding(71000, 0, 0.18), 12780); // LC-9
  assert.equal(withholding(1000, 5000, 0.18), 0);
  assert.equal(withholding(286500, 60000, 0.13), 29445); // ZL 四月包：毛额 286500 - 免缴 60000
});

test('SUP-A 最低补足与员工缴费', () => {
  // TS-53：480 分钟 @2350 分/时 = 18800；TC 下限 2400*8=19200 -> 补足 400
  assert.equal(minimumTopUp(480, 18800, 'TC', master.schemes), 400);
  assert.equal(minimumTopUp(480, 19200, 'TC', master.schemes), 0);
  // TS-44 份额时薪 2580 > ZL 2200 / TC 2400，无补足
  assert.equal(minimumTopUp(147, 6321, 'ZL', master.schemes), 0);
  assert.equal(minimumTopUp(273, 11739, 'TC', master.schemes), 0);
  assert.equal(supEmployeeContribution(19200, 'TC', master.schemes), 1152);
  assert.equal(supEmployeeContribution(118000, 'ZL', master.schemes), 5900); // SUP-19 回执互证
  assert.equal(supEmployeeContribution(54000, 'TC', master.schemes), 3240); // SUP-88 回执互证
});

test('包级税额按毛额分摊到行且尾差守恒', () => {
  const taxes = allocateTaxToLines([71000, 19200], 16236);
  assert.deepEqual(taxes, [12780, 3456]);
  assert.equal(taxes.reduce((a, b) => a + b, 0), 16236);
});

test('更正窗口与财年', () => {
  assert.equal(withinReopenWindow('ZL', '2027-04-10T17:15:00+08:00', '2027-04-17', master.schemes), true);
  assert.equal(withinReopenWindow('ZL', '2027-01-12T10:00:00+08:00', '2027-04-17', master.schemes), false); // 95 > 75
  assert.equal(withinReopenWindow('TC', '2027-04-08T10:00:00+08:00', '2027-04-17', master.schemes), true); // 9 < 92
  assert.equal(fiscalYear('TC', '2027-03-27'), 2026);
  assert.equal(fiscalYear('TC', '2027-04-01'), 2027);
  assert.equal(fiscalYear('ZL', '2026-12-15'), 2026);
  assert.equal(overlapMinutes(540, 840, 540, 840), 300);
  assert.equal(overlapMinutes(480, 780, 540, 900), 240);
});

test('共享免缴额度台账：唯一上限、签收扣用、移交接受/拒绝差额', () => {
  const ledger = buildQuotaLedger(master.allowance);
  const q = ledger.get('S-11|2027')!;
  assert.ok(q);
  assert.equal(q.capMinor, 420000);
  assert.equal(q.provenUsed.ZL, 210000);
  assert.equal(q.handoverCredits.TC, 150000);
  assert.equal(q.unresolvedHandovers[0]!.gapMinor, 20000);
  assert.equal(regionPool(q, 'ZL'), 60000); // 420000 - 210000 - 150000
  assert.equal(regionPool(q, 'TC'), 150000);
  const planTc = planExemption(q, 'S-11', 2027, 'TC', [
    { period: '2027-03', grossMinor: 8125 },
    { period: '2027-04', grossMinor: 60775 },
  ]);
  assert.equal(planTc.appliedByPeriod[0]!.appliedMinor, 8125);
  assert.equal(planTc.appliedByPeriod[1]!.appliedMinor, 60775);
  assert.equal(planTc.remainingPoolMinor, 81100);
  const planZl = planExemption(q, 'S-11', 2027, 'ZL', [{ period: '2027-04', grossMinor: 286500 }]);
  assert.equal(planZl.usedTotalMinor, 60000);
  // 未列入合同的人员不适用上限
  const none = planExemption(undefined, 'S-15', 2027, 'TC', [{ period: '2027-04', grossMinor: 90200 }]);
  assert.equal(none.poolMinor, 0);
});

test('多源同区间冲突需负责人确认才能计为不同工时', () => {
  const earnings = [
    { id: 'A', source: 'gate', worker: 'W', workDay: '2027-04-15', kind: 'clock' as const, startMinute: 540, endMinute: 840, minutes: 300, assignment: 'H' },
    { id: 'B', source: 'roster', worker: 'W', workDay: '2027-04-15', kind: 'clock' as const, startMinute: 540, endMinute: 840, minutes: 300, assignment: 'H' },
  ];
  const conflicts = detectTimeConflicts(earnings as never, []);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.overlapMinutes, 300);
  assert.equal(heldEarningIds(conflicts).has('A'), true);
  const confirmed = detectTimeConflicts(earnings as never, [{
    id: 'C1', worker: 'W', workDay: '2027-04-15', earnings: ['A', 'B'], decision: 'distinct', approver: 'M', at: 'x',
  }]);
  assert.equal(confirmed[0]!.confirmed, true);
  assert.equal(heldEarningIds(confirmed).size, 0);
});

test('预付抵扣：同主体放行；跨主体无交接声明阻断并列缺证', () => {
  const targets = [{ instructionId: 'I1', worker: 'S-11', employer: 'Lumen', region: 'ZL' as const, netMinor: 10000 }];
  const same = planPrepaymentOffsets([
    { id: 'P1', worker: 'S-11', employer: 'Lumen', region: 'ZL', amountMinor: 4000, at: 'x' },
  ], targets, new Set(['D-9']));
  assert.equal(same.results[0]!.allowed, true);
  assert.equal(same.results[0]!.appliedMinor, 4000);
  assert.equal(same.netAfterOffset.get('I1'), 6000);

  const crossTargets = [{ instructionId: 'I2', worker: 'S-11', employer: 'Trails', region: 'TC' as const, netMinor: 10000 }];
  const blocked = planPrepaymentOffsets([
    { id: 'P2', worker: 'S-11', employer: 'Lumen', region: 'ZL', targetEmployer: 'Trails', amountMinor: 2000, at: 'x' },
  ], crossTargets, new Set(['D-9']));
  assert.equal(blocked.results[0]!.allowed, false);
  assert.match(blocked.results[0]!.missingEvidence ?? '', /交接声明/);

  const allowed = planPrepaymentOffsets([
    { id: 'P3', worker: 'S-11', employer: 'Lumen', region: 'ZL', targetEmployer: 'Trails', handoverRef: 'D-9', amountMinor: 2000, at: 'x' },
  ], crossTargets, new Set(['D-9']));
  assert.equal(allowed.results[0]!.allowed, true);
  assert.equal(allowed.results[0]!.crossEntity, true);
  assert.equal(allowed.results[0]!.appliedMinor, 2000);
});

test('同一借调分配不造两份最低补足：低时薪工分按份额分别适用两地下限', () => {
  // 时薪 20 XLC 低于 ZL 22 与 TC 24；420 分钟按 J-19 切成 147/273。
  const calc = calculatePayroll({
    master,
    earnings: [{
      id: 'TS-LOW', source: 'gate', workDay: '2027-04-15', assignment: 'H-8', worker: 'S-11',
      kind: 'clock', agreement: 'J-19', minutes: 420, rateHourlyMinor: 2000,
    }],
    confirmations: [],
    confirmedAccounts: new Set(['S-11']),
    cyclePayday: '2027-04-20',
  });
  const zl = calc.segments.find((s) => s.region === 'ZL')!;
  const tc = calc.segments.find((s) => s.region === 'TC')!;
  assert.equal(zl.minutes, 147);
  assert.equal(tc.minutes, 273);
  assert.equal(zl.grossMinor, 4900); // 2.45h * 2000
  assert.equal(tc.grossMinor, 9100); // 4.55h * 2000
  assert.equal(zl.topUpMinor, 490);  // 下限 5390 - 4900
  assert.equal(tc.topUpMinor, 1820); // 下限 10920 - 9100
  // 补足只覆盖各自分配份额；合计 2310，而不是对整笔 420 分钟在两地各补一次（1400+2800）
  assert.equal(zl.topUpMinor + tc.topUpMinor, 2310);
  assert.equal(zl.supBaseMinor, 5390);
  assert.equal(tc.supBaseMinor, 10920);
});
