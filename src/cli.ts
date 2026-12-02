#!/usr/bin/env node
/**
 * 薪酬办理服务命令行。
 *   node src/cli.ts demo                 运行完整演练（导入->核算->部分支付->申报->回执->查询）
 *   node src/cli.ts check                仅运行演练断言检查点
 *   node src/cli.ts payslip <员工> [收入id]
 *   node src/cli.ts finance <Lumen|Trails>
 *   node src/cli.ts trace <收入id|transfer|申报号|回执|案件号>
 *   node src/cli.ts validate             校验 samples 引用完整性
 * 所有金额以分存储，展示为 XLC 元。
 */
import { PayrollService } from './service.ts';
import { loadSamples } from './load.ts';
import { formatXlc } from './money.ts';

const fmt = (minor: number | undefined): string => (minor === undefined ? '—' : `${formatXlc(minor)}`);

function line(char = '─', n = 78): string {
  return char.repeat(n);
}

async function processed(): Promise<PayrollService> {
  const { svc } = await PayrollService.runScenario();
  return svc;
}

function printCheckpoints(report: Awaited<ReturnType<typeof PayrollService.runScenario>>['report']): void {
  console.log('\n=== 演练检查点（合成规则逐条核对）===');
  let pass = 0;
  for (const c of report) {
    if (c.ok) pass++;
    console.log(`${c.ok ? '✅' : '❌'} [${c.id}] ${c.title}`);
    console.log(`   ${c.detail}`);
  }
  console.log(line());
  console.log(`检查点 ${pass}/${report.length} 通过`);
}

function printPayslip(svc: PayrollService, worker: string, earningId?: string): void {
  const slips = svc.payslip(worker, earningId);
  if (slips.length === 0) {
    console.log(`未找到员工 ${worker}${earningId ? ` 收入 ${earningId}` : ''} 的工资条`);
    return;
  }
  for (const p of slips) {
    console.log(line('='));
    console.log(`工资条 员工 ${p.worker} 收入 ${p.earningId}（${p.earning?.kind ?? '?'}，来源 ${p.earning?.source ?? '?'}，工作日 ${p.earning?.workDay ?? '?'}）`);
    if (p.earning?.ref) console.log(`更正指向原款：${p.earning.ref}`);
    console.log(line('-'));
    for (const s of p.segments) {
      console.log(
        `  ${s.region} ${s.employer} 期 ${s.period}(${s.basis}) ${s.attributionKind}${s.agreementId ? `/${s.agreementId}` : ''}` +
        (s.minutes ? ` ${s.minutes}min` : '') +
        ` 毛额 ${fmt(s.grossMinor)}` +
        (s.topUpMinor ? ` 补足 ${fmt(s.topUpMinor)}` : '') +
        ` 税 ${fmt(s.withholdingMinor)}(${Math.round(s.taxRate * 100)}%)` +
        ` SUP扣 ${fmt(s.supDeductionMinor)}` +
        ` 净 ${fmt(s.netPayableMinor)}` +
        (s.conflictHeld ? ' [冲突挂起]' : '') +
        (s.accountConfirmed ? '' : ' [账户未确认]'),
      );
    }
    console.log(line('-'));
    console.log(`  合计：应税毛额 ${fmt(p.totals.grossMinor)}  预扣税 ${fmt(p.totals.taxMinor)}  待遇缴费 ${fmt(p.totals.supMinor)}  应付净额 ${fmt(p.totals.netMinor)}  银行已到账 ${fmt(p.totals.bankPaidMinor)}`);
    if (p.bank.length) {
      console.log('  银行事实：');
      for (const b of p.bank) console.log(`    ${b.transfer} / ${b.batch} ${b.status} ${fmt(b.amountMinor)} @ ${b.at ?? ''}`);
    }
    if (p.instructions.length) {
      console.log('  批次指令：');
      for (const i of p.instructions) {
        console.log(`    ${i.transferId} @ ${i.batchId} [${i.status}] 应付 ${fmt(i.amountMinor)}（预付抵 ${fmt(i.prepaymentOffsetMinor)}）实收 ${fmt(i.paidMinor)}${i.heldReason ? ` 挂起：${i.heldReason}` : ''}`);
      }
    }
    if (p.filings.length) {
      console.log('  申报：');
      for (const f of p.filings) console.log(`    ${f.key} ${f.region} ${f.period} ${f.status}${f.receipt ? ` 回执 ${f.receipt}` : ''}${f.refKey ? ` 关联 ${f.refKey}` : ''} [${f.linkage}]${f.acceptedLineRefs ? ` 接纳 ${f.acceptedLineRefs.join('/')}` : ''}`);
    }
    if (p.contributions.length) {
      console.log('  待遇回执：');
      for (const c of p.contributions) console.log(`    ${c.receipt} ${c.region} ${c.status} 核定基数 ${fmt(c.grossEligibleMinor)} 已缴 ${fmt(c.postedMinor)}${c.transferFrom ? ` 移交自 ${c.transferFrom}` : ''}`);
    }
    console.log('  办理说明：');
    for (const e of p.explanations) console.log(`    · ${e}`);
  }
}

function printFinance(svc: PayrollService, employer: string): void {
  const v = svc.financeView(employer);
  console.log(line('='));
  console.log(`财务主体视图：${v.employer}（本地辖区 ${v.region}，员工 ${v.workers.join('、')}，期间 ${v.periods.join('、')}）`);
  console.log(line('-'));
  console.log(`  责任毛额 ${fmt(v.responsibility.grossMinor)}；分摊预扣税 ${fmt(v.responsibility.taxAllocatedMinor)}；SUP 规则应缴 ${fmt(v.responsibility.supExpectedMinor)}`);
  console.log(`  银行实际到账合计 ${fmt(v.bankActual.paidMinor)}；撤回 ${v.bankActual.reversals.length} 笔`);
  console.log('  批次：');
  for (const b of v.batches) {
    console.log(`    ${b.batchId} ${b.status} 计划 ${fmt(b.plannedMinor)} 实收 ${fmt(b.paidMinor)}${b.claimBy ? ` 认领 ${b.claimBy}` : ''}`);
    for (const t of b.transfers) console.log(`      ${t.transferId} ${t.worker} ${t.status} 指令 ${fmt(t.amountMinor)} 实收 ${fmt(t.paidMinor)}`);
  }
  console.log('  申报与回执：');
  for (const f of v.filings) {
    console.log(`    ${f.key} ${f.region} ${f.period} ${f.worker} ${f.status}${f.receipt ? ` 回执 ${f.receipt}` : ''} [${f.linkage}]${f.refKey ? ` -> ${f.refKey}` : ''}`);
    for (const l of f.lines) console.log(`      line ${l.lineRef}: 毛 ${fmt(l.grossMinor)} 税 ${fmt(l.taxMinor)}${l.deltaTaxMinor !== undefined ? ` 税差额 ${fmt(l.deltaTaxMinor)}` : ''}`);
  }
  console.log('  SUP 缴费核对（已扣 / 本主体尚可扣）：');
  for (const c of v.contributionLedger) {
    console.log(`    ${c.earningId} ${c.region}: 规则应缴 ${fmt(c.ruleExpectedMinor)}；${c.settledReceipt ? `回执 ${c.settledReceipt} 已扣 ${fmt(c.settledPostedMinor)}` : '无回执'}；尚可扣 ${fmt(c.stillDeductibleMinor)}`);
    console.log(`      证据：${c.evidence}`);
  }
  console.log('  待办/缺口：');
  if (v.gaps.length === 0) console.log('    无');
  for (const g of v.gaps) console.log(`    [${g.level}] ${g.code}: ${g.message}`);
}

function printTrace(svc: PayrollService, ref: string): void {
  const t = svc.trace(ref);
  console.log(line('='));
  console.log(`追溯 ${ref}（kind=${t.kind}）`);
  console.log(JSON.stringify(t, (_k, value) => (typeof value === 'bigint' ? Number(value) : value), 2));
}

function printReconciliation(svc: PayrollService): void {
  console.log('\n=== 对账事项（财务/专员工作台）===');
  for (const i of svc.reconciliationItems()) {
    const icon = i.level === 'error' ? '❌' : i.level === 'warning' ? '⚠️' : i.level === 'ok' ? '✅' : 'ℹ️';
    console.log(`${icon} [${i.code}] ${i.subject}: ${i.message}${i.amountMinor !== undefined ? `（${formatXlc(i.amountMinor)} XLC）` : ''}`);
  }
}

function printSettlement(svc: PayrollService): void {
  const rows = svc.interEntityReport();
  console.log(line('='));
  console.log('跨主体结算说明（协议分配收入：谁承担 vs 哪笔资金已付）');
  for (const r of rows) {
    console.log(line('-'));
    console.log(`收入 ${r.earningId}（${r.worker}，${r.workDay}，协议 ${r.agreementId}）${r.singlePayerMultiAttribution ? '  ⚠ 单一付款主体覆盖多主体归属' : ''}`);
    for (const b of r.branches) {
      console.log(`  归属 ${b.employer}/${b.region} 期 ${b.period}${b.minutes ? ` ${b.minutes}min` : ''}: 毛 ${fmt(b.grossMinor)} 税 ${fmt(b.taxMinor)} SUP ${fmt(b.supMinor)} 净归属 ${fmt(b.netAttributedMinor)} 申报 ${b.filingKeys.join('/') || '—'}`);
    }
    console.log('  资金分支：');
    for (const f of r.funding) {
      console.log(`    [${f.kind}] ${f.ref} @ ${f.batch} 付款主体 ${f.employer} ${fmt(f.amountMinor)}${'status' in f ? ` ${(f as { status?: string }).status ?? ''}` : ''}`);
    }
    console.log(`  ${r.note}`);
    if (r.corrections.length) console.log(`  更正链：${r.corrections.map((c) => `${c.key}->${c.refKey}(${c.status})`).join('；')}`);
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'demo';
  if (cmd === 'validate') {
    const s = loadSamples(new URL('../samples', import.meta.url).pathname);
    const svc = new PayrollService();
    const issues = svc.validateReferences();
    console.log(`样本载入：${s.people.length} 人，${s.assignment.length} 任职，${s.earnings.length} 收入，${s.bank.length} 银行事实，${s.filings.length} 申报，${s.contributions.length} 缴费回执`);
    if (issues.length === 0) console.log('引用完整性：全部通过');
    else for (const i of issues) console.log(`[${i.level}] ${i.code} ${i.message}`);
    return;
  }
  if (cmd === 'demo' || cmd === 'check') {
    const { report, svc } = await PayrollService.runScenario();
    printCheckpoints(report);
    if (cmd === 'demo') {
      printReconciliation(svc);
      console.log('\n=== 员工视角示例：S-11 / CM-8 ===');
      printPayslip(svc, 'S-11', 'CM-8');
      console.log('\n=== 员工视角示例：S-11 / TS-40（晚领上一财年补发）===');
      printPayslip(svc, 'S-11', 'TS-40');
      console.log('\n=== 财务视角：Lumen（旧主体）===');
      printFinance(svc, 'Lumen');
      console.log('\n=== 财务视角：Trails（新主体）===');
      printFinance(svc, 'Trails');
    }
    const failed = report.filter((c) => !c.ok);
    if (failed.length > 0) process.exitCode = 1;
    return;
  }
  const svc = await processed();
  if (cmd === 'payslip') printPayslip(svc, process.argv[3]!, process.argv[4]);
  else if (cmd === 'finance') printFinance(svc, process.argv[3]!);
  else if (cmd === 'settlement') printSettlement(svc);
  else if (cmd === 'trace') printTrace(svc, process.argv[3]!);
  else {
    console.log(`未知命令 ${cmd}；可用：demo | check | payslip <worker> [earning] | finance <employer> | settlement | trace <ref> | validate`);
    process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
