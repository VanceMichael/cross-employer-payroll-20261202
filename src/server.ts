/**
 * 零依赖 HTTP 薪酬办理服务（Node 22 原生 TS）。
 * 启动：npm run serve（默认端口 8080，可用 PORT 环境变量）。
 * 启动时运行随仓库的完整演练来件包，之后所有查询基于已续办的服务状态。
 *
 * 路由：
 *   GET /api/health
 *   GET /api/checkpoints                 演练检查点
 *   GET /api/reconciliation               对账事项
 *   GET /api/payslip/:worker[?earning=]  员工工资条（按一笔收入查当期与更正）
 *   GET /api/finance/:employer            财务主体清单：责任、实收、申报、缴费缺口
 *   GET /api/trace/:ref                   收入/转账/申报/回执/案件追溯
 *   GET /api/state                        核算包与批次总览
 */
import { createServer } from 'node:http';
import { PayrollService } from './service.ts';

const PORT = Number(process.env.PORT ?? 8080);

function json(res: import('node:http').ServerResponse, code: number, body: unknown): void {
  const payload = JSON.stringify(body, (_k, v) => (v instanceof Set ? [...v] : v));
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

async function main(): Promise<void> {
  const { svc, report } = await PayrollService.runScenario();
  console.log(`薪酬办理服务已启动：${report.filter((c) => c.ok).length}/${report.length} 检查点通过；端口 ${PORT}`);

  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const path = url.pathname;
      if (req.method === 'GET' && path === '/api/health') {
        json(res, 200, { ok: true, now: svc.now, cyclePayday: svc.cyclePayday, checkpoints: report.length });
        return;
      }
      if (req.method === 'GET' && path === '/api/checkpoints') {
        json(res, 200, { checkpoints: report });
        return;
      }
      if (req.method === 'GET' && path === '/api/reconciliation') {
        json(res, 200, { items: svc.reconciliationItems() });
        return;
      }
      if (req.method === 'GET' && path === '/api/settlement') {
        json(res, 200, { rows: svc.interEntityReport() });
        return;
      }
      if (req.method === 'GET' && path === '/api/state') {
        json(res, 200, {
          packages: svc.calc.packages,
          segments: svc.calc.segments.length,
          conflicts: svc.calc.conflicts,
          batches: [...svc.batches.values()],
          filings: [...svc.filings.values()].map((f) => ({ key: f.key, status: f.status, refKey: f.refKey, linkage: f.linkage })),
        });
        return;
      }
      const payslip = path.match(/^\/api\/payslip\/([^/]+)$/);
      if (req.method === 'GET' && payslip) {
        const earning = url.searchParams.get('earning') ?? undefined;
        json(res, 200, { payslips: svc.payslip(payslip[1]!, earning) });
        return;
      }
      const finance = path.match(/^\/api\/finance\/([^/]+)$/);
      if (req.method === 'GET' && finance) {
        json(res, 200, { view: svc.financeView(decodeURIComponent(finance[1]!)) });
        return;
      }
      const trace = path.match(/^\/api\/trace\/(.+)$/);
      if (req.method === 'GET' && trace) {
        json(res, 200, { trace: svc.trace(decodeURIComponent(trace[1]!)) });
        return;
      }
      json(res, 404, { error: 'not found', routes: ['/api/health', '/api/checkpoints', '/api/reconciliation', '/api/settlement', '/api/state', '/api/payslip/:worker', '/api/finance/:employer', '/api/trace/:ref'] });
    } catch (err) {
      json(res, 500, { error: (err as Error).message });
    }
  });

  server.listen(PORT, () => {
    console.log(`http://localhost:${PORT}/api/health`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
