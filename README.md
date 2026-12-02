# 调动及补发的薪资交换服务（Node.js + TypeScript）

钟岭 ZL 与同川 TC 是两个合成薪资辖区，货币 XLC（一律以「分」入账），不涉及真实员工或税制。
辖区与交换规则见 [contracts/rules.md](contracts/rules.md) 与 [contracts/wire.md](contracts/wire.md)；
`npm test` 中的 `test/registers.test.ts` 继续核对 `samples/` 示例的员工、任职、批次与回执引用。

本仓库在合成规则之上实现了一个可续办的薪酬办理服务：新一轮出勤导入后，可以从**核算 → 批次规划 →
部分支付/撤回 → 两地申报与更正 → SUP-A 缴费投递与回执核对 → 员工/财务/机关三类查证**全程跑通；
人事、工时、佣金、银行、申报、缴费、调查等后来到达的凭据都能继续入库处理。

## 运行环境与命令

- Node.js `>=22.18 <23`（使用 Node 原生 TypeScript 类型剥离运行 `.ts`，**运行时零依赖**）。
- `npm test`：运行 `test/*.test.ts`（原始引用核对 + 规则单测 + 端到端演练，共 23 个用例）。
- `npm run typecheck`：`tsc --noEmit` 严格类型检查（devDependencies 仅类型工具）。
- `npm run demo`：运行完整脚本化演练，打印 23 个规则检查点、对账工作台、员工工资条与两位财务视图。
- `npm run check`：只跑演练检查点（有失败时退出码 1）。
- `npm run serve`：启动零依赖 HTTP 服务（默认 `PORT=8080`）。
- 命令行查证（均基于跑完演练后的同一服务状态）：
  - `node src/cli.ts validate`：校验 `samples/` 引用完整性。
  - `node src/cli.ts payslip S-11 CM-8`：员工按一笔收入查当期与更正工资条。
  - `node src/cli.ts payslip S-11 TS-40`：晚领上一财年补发的「新到账 + 旧期补差」解释。
  - `node src/cli.ts finance Lumen` / `finance Trails`：财务主体责任、实收、申报、缴费已扣/可扣与缺口。
  - `node src/cli.ts settlement`：跨主体结算说明，逐笔协议分配收入并列归属分支与真实资金分支（谁承担/哪笔付了）。
  - `node src/cli.ts trace CM-8` / `trace BK-02` / `trace SUP-19` / `trace NL-71-C1` / `trace INV-1`：
    追溯原所属期、真实资金分支、申报更正链与待遇转移链。

HTTP 路由：`GET /api/health`、`/api/checkpoints`、`/api/reconciliation`、`/api/settlement`、`/api/state`、
`/api/payslip/:worker?earning=`、`/api/finance/:employer`、`/api/trace/:ref`。

## 代码结构

| 模块 | 职责 |
| --- | --- |
| `src/model.ts` | 全部领域类型与来件结构（人员/任职/协议/辖区/额度/收入/银行/申报/缴费/预付/调查）。 |
| `src/money.ts` | 分单位整数金额、四舍五入、`splitWithRemainder`（按比例取整、末项余数、合计守恒）。 |
| `src/rules.ts` | 辖区规则可执行版：ZL 现金月申报（财年 1 月起、13%、due 10/reopen 75）、TC 实际发生期（财年 4 月起、18%、due 14/reopen 92）；预扣基数下限 0；SUP-A 最低时薪 22/24 XLC 与缴费 5%/6%；窗口、财年、税额行分摊、区间重合。 |
| `src/allocate.ts` | J-19 借调比例分配（分钟配额取整、末项余数）；多源同区间工时冲突检出与负责人确认闸门。 |
| `src/quota.ts` | 共享年度免缴额度台账：按「人员+年度」唯一；已签收扣用 `priorUsedMinor`、交接接受 `acceptedMinor` 入账，未接受差额列缺证；两地池之和 + 已扣用 = 上限。 |
| `src/payroll.ts` | 纯核算内核：收入→主体/地区/期间段，协议分配与毛额守恒，冲突挂起，免缴池按期间消费，包级税额与行分摊，SUP 测算。 |
| `src/bank.ts` | 银行台账：批次认领、transfer 状态史（SENT/ACCEPTED/PAID/REFUSED/REVERSED 独立事实）、到账合计、第二笔补发支出范围闸门。 |
| `src/filings.ts` | 申报模型与规划：已签收申报不覆盖，生成 `原号-C1` 差额更正并链接；未覆盖段按员工/地区/主体/期间聚合新申报；部分接纳（lineRef 子集）生成 `-FOLLOWUP` 附原关联补报；超窗更正拦截。 |
| `src/benefits.ts` | SUP-A 缴费合并、移交链核对（`transferFrom` 只认原回执实缴，不造新地缴费）、投递生成、追溯加薪补差、财务已扣/尚可扣清单。 |
| `src/prepay.ts` | 前置预付抵扣：同主体直接抵；跨主体必须有已登记交接声明（如 D-9），否则阻断并说明缺什么。 |
| `src/service.ts` | 有状态编排 `PayrollService`：来件入库、重算、批次规划（币种+主体+辖区归批、账户闸门、预付抵扣、幂等重建）、银行事实登记、申报生成与回执、缴费投递、调查结案、三类查询视图，以及脚本化演练 `runScenario()`。 |
| `src/cli.ts` / `src/server.ts` | 命令行与 HTTP 接口。 |
| `scenario/arrivals/` | 演练的后续来件包（账户确认、新一轮出勤与冲突、负责人确认、预付、银行事件、调查结论、申报回执、缴费回执）。 |
| `test/` | 原始引用测试 + 规则单测 + 端到端演练断言。 |

## 演练故事与关键数字（全部由测试锁定）

员工 `S-11` 于 2027-04-02 由 Lumen（ZL）调入 Trails（TC）；借调协议 `J-19`（2027-03-26..04-16，
双方认可）按 Lumen 0.35 / Trails 0.65 分配同一工分：

- `TS-44`（420 分钟、25.80 XLC/h，毛 18,060 分）→ Lumen 147 分钟/6,321 分，Trails 273 分钟/11,739 分。
  旧银行事实 `BK-02` 已按全额旧口径 PAID 15,712（=18,060−税 2,348，与 `NL-71` 回执 NR-12 互证）；
  服务据此生成 `NL-71-C1`（TS-44 ZL 份额 6,321、分摊税 650、税差 −1,698、毛差 −11,739）。
- `TS-49`（480 分钟、26.80 XLC/h，毛 21,440）→ 168/312 分钟，7,504/13,936 分；
  旧申报 `NL-74` 后被 ACCEPTED（旧全额税 3,859），生成 `NL-74-C1`（TC 份额税 0、税差 −3,859）。
- 共享免缴声明 `D-9`：年度上限 420,000；ZL 已签收扣用 210,000；申请移交 TC 170,000、TC 接受 150,000
  （20,000 未签收，列为缺证）。当前可用池：ZL 残余 60,000、TC 凭交接 150,000；
  ZL 四月包（毛 286,500）抵 60,000 后税 29,445；TC S-11 两期（2027-03 的 8,125 与 2027-04 的 60,775）
  被 150,000 池全额覆盖、税为 0。额度合计守恒，同一回执不会为两主体重复增加额度。
- `S-15`（首次发薪账户 `null`）的照护津贴 `LC-9` 71,000 与新工时 `TS-53`（时薪 23.50 < TC 下限 24，
  补足 400）照常核算：TC 包毛 90,200、税 16,236（LC-9 12,780、TS-53 3,456）；
  LC-9 不计 SUP 基数，净 58,220；TS-53 SUP 缴费 1,152（回执 `SUP-91`）。账户确认前支付指令挂起，
  不影响工资条净额与扣缴判断；确认后经 `PR-2` 预付 10,000 抵扣入批并到账。
- 新导入 `TS-54/TS-55` 在 2027-04-15 同区间同分钟（门禁 vs 现场名册），先判冲突挂起；
  负责人 `TCF-1` 确认是两段不同工作后释放，各按协议分到 Trails 195 分钟/8,775 分。
- 佣金 `CM-8`（213,400，归属 Lumen/ZL，绩效归支付期）出现旧主体未查明实发 `BK-03`（BT-10，PAID 97,440，
  案件 `INV-1`）与新主体表面相同请求 `BK-04`（Trails，SENT 50,000，案件 `INV-2`）。
  闸门要求先把同次应发回到原收入/主体/批次；`INV-1` 结论确认 BK-03 属 CM-8/Lumen/BT-10
  （连同 BK-01 共核实 209,440），BK-04 仍因主体不符且无第二笔范围被 `REFUSED`，两案结案。
- 晚领补发 `TS-40`（2027-03-27 三月工时，300 分钟）按协议拆分：ZL 份额 4,375 走 4 月现金当期申报
  （`NL-NEW-ZL-...`），TC 份额 8,125 属 TC 2027-03 实际期，联原申报 `NL-60`（税 2,250）生成
  `NL-60-C1` 差额（税 0、差 −2,250，在 92 天窗口内）——工资条同时解释「当期新到账 + 旧期申报补差」。
  旧雇主追溯加薪 `RA-26`（36,000，ref `TS-30`）对应 ZL 2026-12 旧账期 `NL-4`/回执 `SUP-01`；
  对 `NL-5` 的超 75 天更正被 REJECTED，RA-26 只按现金交付月进入 2027-04 当期申报，
  并按 SUP-01 登记范围补办 SUP-A 差额 36,000×5%=1,800。
- `SUP-94` 把 ZL 回执 `SUP-19`（CM-8，核定基数 118,000、已缴 5,900）向 TC 移交，状态 REJECTED：
  只保留原回执证据，不形成 TC 新增缴费；`SUP-88`（TS-49/TC，核定 54,000、缴 3,240）按机关回执办理，
  与服务测算差异留档。缴费投递与代扣申报分别受理：TS-53 缴费接受（SUP-91）而 TS-51 投递被拒，
  互不影响已接受事实；`NL-NEW-TC-2027-04-Trails` 被部分接纳（仅 TS-44/TS-51），
  未接纳三行进入 `-FOLLOWUP` 补报。
- 支付侧保留三种独立事实：批次认领（`BATCH_CLAIM`）、员工到账（PAID，含 TS-52 仅到 2,000 的部分支付）、
  撤回回报（TS-55 到账后 REVERSED）。Lumen 批次 SETTLED（抵扣 PR-1 后净付 6,577）；
  Trails 批次 PARTIAL_PAID（实收 64,812 = TS-52 部分 2,000 + LC-9 50,224 + TS-53 12,588）。

## 扩展方式

- 新来件按 `src/load.ts` 的约定放入任意目录，用 `loadSamples(dir)` / `loadArrivals(dir)` 载入，
  或直接调用 `PayrollService` 的 `ingest*` / `registerBankFact` / `processFilingResponse` /
  `applyContributionReceipt` 续办；`recalculate()` 与 `planBatches()` 幂等，可反复处理后来凭据。
- 所有规则集中在 `src/rules.ts` 与 `people.json` 的 `schemes`，修改合成参数后单测与演练检查点会立即给出回归。
