import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { PayrollService, type ScenarioCheckpoint } from '../src/service.ts';

let svc: PayrollService;
let report: ScenarioCheckpoint[];

before(async () => {
  ({ svc, report } = await PayrollService.runScenario());
});

test('完整演练的全部合成规则检查点通过', () => {
  const failed = report.filter((c) => !c.ok);
  assert.equal(failed.length, 0, `失败检查点：\n${failed.map((c) => `${c.id}: ${c.detail}`).join('\n')}`);
  assert.ok(report.length >= 23);
});

test('样本与后续来件引用完整性无 error', () => {
  const errors = svc.validateReferences().filter((i) => i.level === 'error');
  assert.deepEqual(errors, [], errors.map((e) => `${e.code} ${e.message}`).join('; '));
});

test('重复补发闸门：调查前后的支出范围与终态', () => {
  const beforeDecision = svc.evaluateDuplicate('BK-04');
  // 场景已跑完（INV-1/INV-2 均关闭、BK-04 REFUSED）；直接核对最终台账事实
  assert.equal(svc.bank.transfers.get('BK-04')?.status, 'REFUSED');
  assert.equal(svc.bank.transfers.get('BK-03')?.status, 'PAID');
  assert.equal(svc.investigations.get('INV-1')?.status, 'RESOLVED');
  assert.equal(svc.investigations.get('INV-2')?.status, 'RESOLVED');
  assert.ok(beforeDecision);
  assert.equal(beforeDecision?.attributedEmployer, 'Lumen');
  // CM-8 已核实到账 BK-01 112000 + BK-03 97440 = 209440；无未结案件
  assert.equal(beforeDecision?.verifiedPaidMinor, 209440);
  assert.equal(beforeDecision?.unknownPaidMinor, 0);
});

test('账户闸门不影响 S-15 工资条税额，确认后入批并实收', () => {
  const slip = svc.payslip('S-15', 'LC-9')[0]!;
  assert.equal(slip.totals.taxMinor, 12780);
  assert.equal(slip.totals.netMinor, 58220);
  assert.equal(slip.segments[0]!.supQualified, false);
  const finance = svc.financeView('Trails');
  assert.equal(finance.bankActual.paidMinor, 64812); // TS-52 部分 2000 + LC-9 50224 + TS-53 12588
  const lc9Instruction = [...svc.instructions.values()].find((i) => i.earningId === 'LC-9')!;
  assert.equal(lc9Instruction.status, 'PAID');
  assert.equal(lc9Instruction.paidMinor, 50224); // PR-2 分摊抵扣 7996
});

test('申报链：原申报不可覆盖，差额更正与部分接纳补报可追溯', () => {
  assert.equal(svc.filings.get('NL-71')?.status, 'ACCEPTED');
  const c71 = svc.filings.get('NL-71-C1')!;
  assert.equal(c71.refKey, 'NL-71');
  assert.equal(c71.lines[0]!.grossMinor, 6321);
  assert.equal(c71.lines[0]!.originalGrossMinor, 18060);
  assert.equal(c71.lines[0]!.deltaGrossMinor, -11739);
  const c74 = svc.filings.get('NL-74-C1')!;
  assert.equal(c74.lines[0]!.deltaTaxMinor, -3859);
  const c60 = svc.filings.get('NL-60-C1')!;
  assert.equal(c60.refKey, 'NL-60');
  assert.equal(c60.lines[0]!.originalTaxMinor, 2250);
  const partial = svc.filings.get('NL-NEW-TC-2027-04-Trails')!;
  assert.equal(partial.status, 'PARTIAL');
  assert.deepEqual(partial.acceptedLineRefs, ['TS-44', 'TS-51']);
  const follow = svc.filings.get('NL-NEW-TC-2027-04-Trails-FOLLOWUP')!;
  assert.equal(follow.refKey, partial.key);
  assert.deepEqual(follow.lines.map((l) => l.lineRef), ['TS-52', 'TS-54', 'TS-55']);
  // 超窗旧申报 NL-5 保持 REJECTED，RA-26 进入当期 ZL 新申报
  assert.equal(svc.filings.get('NL-5')?.status, 'REJECTED');
  const newZl = svc.filings.get('NL-NEW-ZL-2027-04-Lumen')!;
  assert.ok(newZl.lines.some((l) => l.lineRef === 'RA-26'));
});

test('SUP-A 缴费：移交不新增额度、追溯补差、投递独立成败', () => {
  assert.equal(svc.contributions.get('SUP-94')?.status, 'REJECTED');
  assert.equal(svc.contributions.get('SUP-19')?.postedMinor, 5900);
  assert.equal(svc.contributions.get('SUP-88')?.postedMinor, 3240);
  assert.equal(svc.contributions.get('SUP-91')?.status, 'ACCEPTED');
  assert.equal(svc.contributions.get('SUP-91')?.postedMinor, 1152);
  const makeup = svc.submission.find((s) => s.submissionId === 'SUP-MAKEUP-SUP-01')!;
  assert.equal(makeup.expectedPostedMinor, 1800);
  const rejected = svc.submission.find((s) => s.segmentId.startsWith('TS-51#TC'))!;
  assert.equal(rejected.status, 'REJECTED');
});

test('员工按一笔收入查到当期与更正工资条（TS-40 双期）', () => {
  const slip = svc.payslip('S-11', 'TS-40')[0]!;
  const periods = slip.segments.map((s) => `${s.region}:${s.period}`).sort();
  assert.deepEqual(periods, ['TC:2027-03', 'ZL:2027-04']);
  assert.ok(slip.filings.some((f) => f.key === 'NL-60-C1' && f.refKey === 'NL-60'));
  assert.ok(slip.explanations.some((e) => e.includes('旧期申报补差') || e.includes('旧期')));
  const cm8 = svc.payslip('S-11', 'CM-8')[0]!;
  assert.equal(cm8.segments[0]!.employer, 'Lumen');
  assert.equal(cm8.segments[0]!.region, 'ZL');
  assert.ok(cm8.contributions.some((c) => c.receipt === 'SUP-94' && c.transferFrom === 'SUP-19'));
});

test('资金追溯：CM-8 原收入、双银行分支、申报与待遇链条完整', () => {
  const trace = svc.trace('CM-8');
  assert.equal(trace.kind, 'earning');
  assert.ok((trace as { fundBranches: unknown[] }).fundBranches.length >= 3); // BK-01/BK-03/BK-04
  const sup19 = svc.trace('SUP-19');
  assert.equal(sup19.kind, 'contribution');
  const chain = sup19 as { transferTargets: Array<{ receipt: string }> };
  assert.ok(chain.transferTargets.some((t) => t.receipt === 'SUP-94'));
  const bk02 = svc.trace('BK-02');
  assert.equal(bk02.kind, 'transfer');
});

test('批次认领/到账/撤回三类事实分别存在且批次状态正确', () => {
  const lumen = svc.batches.get('BAT-ZL-Lumen-2027-04')!;
  assert.equal(lumen.status, 'SETTLED');
  assert.equal(lumen.paidAmountMinor, 6577);
  assert.ok(lumen.claimBy);
  const trails = svc.batches.get('BAT-TC-Trails-2027-04')!;
  assert.equal(trails.status, 'PARTIAL_PAID');
  assert.equal(trails.paidAmountMinor, 64812);
  assert.ok(svc.bank.reversals.some((r) => r.transfer === 'BK-PAY-TS_55_TC_Trails'));
});

test('跨主体结算说明并列归属分支与真实资金分支（TS-44 旧款整笔由 Lumen 支付）', () => {
  const rows = svc.interEntityReport();
  const ts44 = rows.find((r) => r.earningId === 'TS-44')!;
  assert.ok(ts44);
  assert.equal(ts44.singlePayerMultiAttribution, true);
  assert.deepEqual(ts44.branches.map((b) => b.employer).sort(), ['Lumen', 'Trails']);
  const bk02 = ts44.funding.find((f) => f.ref === 'BK-02')!;
  assert.equal(bk02.employer, 'Lumen');
  assert.equal(bk02.amountMinor, 15712);
  assert.ok(ts44.corrections.some((c) => c.key === 'NL-71-C1'));
  // TS-40 同样双归属，且 ZL 指令资金与 TC 分支都在报告中
  const ts40 = rows.find((r) => r.earningId === 'TS-40')!;
  assert.ok(ts40.branches.some((b) => b.region === 'TC' && b.period === '2027-03'));
  assert.ok(ts40.funding.some((f) => f.ref === 'BK-PAY-TS_40_ZL_Lumen'));
});
