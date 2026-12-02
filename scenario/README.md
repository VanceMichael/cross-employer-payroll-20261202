# 演练后来来件包（scenario/arrivals）

`samples/` 是演练开始时的交换基线（人员/任职/协议/辖区/额度 + 首批收入、银行、申报、缴费）。
本目录是薪酬专员在同一发薪周期内**后来到达的凭据**，由 `src/service.ts` 的 `runScenario()`
按固定阶段顺序入库并办理；`test/scenario.test.ts` 与 `npm run demo` 共用同一脚本。

| 文件 | 内容 | 驱动的规则 |
| --- | --- | --- |
| `accounts.json` | S-15 首次发薪账户确认 `Staff-Trails-9173`（2027-04-11）。 | 账户未确认只挂支付、不影响核算；确认后入 Trails 批次。 |
| `income-round2.ndjson` | 新一轮出勤 TS-51/52/53/54/55；补达 3 月借调工时 TS-40；2026-12 历史原件 TS-30（`historical`，仅追溯）；旧雇主追溯加薪 RA-26（ref TS-30）。 | 协议分配、冲突区间、TC 最低补足、跨期归属、追溯补差。 |
| `time-confirmations.ndjson` | 负责人 TCF-1 确认 TS-54/TS-55 为两段不同工作。 | 多源冲突须负责人确认才能计不同工时。 |
| `prepayments.ndjson` | PR-1 同主体预付 50,000（Lumen）；PR-2 S-15 预付 10,000（Trails）；PR-3 Lumen→Trails 跨主体预付 20,000，凭交接声明 D-9。 | 预付抵扣限原应付同主体；跨主体须有效交接声明。 |
| `bank-arrivals.ndjson` | BK-01 转 PAID；BT-10 批次认领；旧主体未查明实发 BK-03（INV-1）；新主体表面相同请求 BK-04（INV-2）。 | 批次认领/到账独立事实；第二笔支出范围闸门。 |
| `investigations.ndjson` | INV-1 结论：BK-03 确认为 CM-8/Lumen/BT-10 同次第二笔。 | 待调查同次应发回到原收入、主体、批次。 |
| `filing-arrivals.ndjson` | NL-60（TC 2027-03 TS-40 已签收）、NL-74 转 ACCEPTED、NL-4/NL-5（2026-12 旧期与超窗驳回）、NL-NEW-TC 部分接纳回执（TS-44/TS-51）。 | 更正链接原申报、窗口、部分接纳补报。 |
| `contribution-arrivals.ndjson` | SUP-01（2026-12 TS-30 回执 1,000）；SUP-94 移交被 REJECTED。 | 追溯加薪补差基数；跨主体移交不新增缴费。 |

所有金额单位均为分（XLC minor），时间戳带 `+08:00`。这些文件是合成数据，可自由修改后用
`node src/cli.ts demo` 或 `npm test` 观察服务行为与检查点变化。
