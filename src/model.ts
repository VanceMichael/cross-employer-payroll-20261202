/**
 * 薪酬办理服务的领域模型。
 * 全部为合成数据：钟岭 ZL / 同川 TC 两个合成辖区，货币 XLC（分入账）。
 * 字段命名与 samples/*.json|ndjson|csv 中的来件保持一致，便于直接载入。
 */

export type Region = 'ZL' | 'TC';
export type Currency = 'XLC';

/** 收入原件种类。clock=现场工时；commission=佣金；careAllowance=照护待遇；
 *  backpay=跨期补发/追溯；supplement=专项补发；allowance=已兑现津贴。 */
export type EarningKind =
  | 'clock'
  | 'commission'
  | 'careAllowance'
  | 'backpay'
  | 'supplement'
  | 'allowance';

export type BankStatus = 'SENT' | 'ACCEPTED' | 'PAID' | 'REFUSED' | 'REVERSED';
export type FilingStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'PENDING'
  | 'ACCEPTED'
  | 'PARTIAL'
  | 'REJECTED'
  | 'CORRECTED';
export type ContributionStatus = 'PENDING' | 'ACCEPTED' | 'REFERRED' | 'PARTIAL' | 'REJECTED';
export type ConfirmationDecision = 'distinct' | 'duplicate';

export interface Person {
  id: string;
  /** 员工本人收款账户；首次发薪未确认时为 null。 */
  account: string | null;
  currency: string;
  name?: string;
}

/** 任职区间左闭右开 [from, to)，日期为 YYYY-MM-DD。 */
export interface Assignment {
  id: string;
  worker: string;
  employer: string;
  region: Region;
  from: string;
  to: string;
}

/** 双方认可的借调协议；allocation 为用工主体 -> 分配比例（顺序即末项余数顺序）。 */
export interface Agreement {
  agreement: string;
  worker: string;
  from: string;
  to: string;
  allocation: Record<string, number>;
  acceptedBy: string[];
}

export interface Scheme {
  region: Region;
  /** cash=按现金交付月申报（ZL）；earning=按工作实际发生期申报（TC）。 */
  basis: 'cash' | 'earning';
  rate: number;
  dueDays: number;
  reopenDays: number;
  /** SUP-A 每小时最低合法工资（XLC 元）与员工缴费比例。 */
  supMinHourlyXlc?: number;
  supEmployeeRate?: number;
}

/** 共享年度免缴额度 / 交接声明（samples/people.json allowance）。 */
export interface AllowanceDecl {
  reference: string;
  worker: string;
  year: number;
  limitMinor: number;
  priorUsedMinor: number;
  transferRequestedMinor: number;
  acceptedMinor: number;
  source: Region;
  target: Region;
}

/** 收入原件（earnings.ndjson 及后续更正来件同构）。 */
export interface Earning {
  id: string;
  source: string;
  workDay: string;
  assignment: string;
  worker: string;
  kind: EarningKind;
  /** 借调协议引用；clock 命中有效协议时按比例分配。 */
  agreement?: string;
  minutes?: number;
  rateHourlyMinor?: number;
  grossMinor?: number;
  /** 当日分钟区间（0..1440），用于多源重合核对。 */
  startMinute?: number;
  endMinute?: number;
  /** 带适用时段的收入归属更正：显式指定归属主体/地区。 */
  attribution?: { employer: string; region: Region };
  /** 更正/补发指向的原收入 id（correction ref）。 */
  ref?: string;
  applicableFrom?: string;
  applicableTo?: string;
  /** 现金/支付发生时间（晚到账、跨期判定用）；缺省由银行事实补。 */
  paidAt?: string;
  /** 历史账期原件：仅作追溯/引用证据，不进入本轮核算。 */
  historical?: boolean;
  note?: string;
}

/** 银行来件：一笔 transfer 在 batch 内的独立事实（快照或状态事件）。 */
export interface BankFact {
  kind?: 'TRANSFER' | 'BATCH_CLAIM' | 'REVERSAL';
  batch: string;
  employer: string;
  worker: string;
  earning: string;
  transfer: string;
  at: string;
  status: BankStatus;
  amountMinor: number;
  /** 状态事件指向的既有 transfer（如 ACCEPTED->PAID、撤回）。 */
  refTransfer?: string;
  memo?: string;
  /** 关联的待调查案件号（旧主体未查明实发 / 表面相同补发）。 */
  caseId?: string;
  /** 批次认领编号/认领方。 */
  claimBy?: string;
  reason?: string;
}

/** 税务机关申报来件（periods.ndjson 同构），key 为机关申报号。 */
export interface FilingWire {
  key: string;
  region: Region;
  employer: string;
  period: string; // YYYY-MM
  lineRef: string; // 收入原件 id（单行来件）；多行内部模型见 Filing
  status: FilingStatus;
  receipt?: string;
  at?: string;
  /** 更正申报指向的已签收原申报号。 */
  refKey?: string;
  /** 部分接纳时被接受的 lineRef 子集。 */
  acceptedLineRefs?: string[];
  note?: string;
}

/** SUP-A 待遇缴费/移交回执（contributions.ndjson 同构）。 */
export interface ContributionRecord {
  region: Region;
  employee: string;
  employer: string;
  scheme: string;
  period: string;
  income: string;
  grossEligibleMinor?: number;
  at: string;
  status: ContributionStatus;
  receipt: string;
  postedMinor: number;
  /** 跨主体移交指向的原回执号。 */
  transferFrom?: string;
  note?: string;
}

/** 工时冲突的负责人确认。 */
export interface TimeConfirmation {
  id: string;
  worker: string;
  workDay: string;
  earnings: string[];
  decision: ConfirmationDecision;
  approver: string;
  at: string;
  note?: string;
}

/** 员工收款账户确认来件。 */
export interface AccountConfirmation {
  worker: string;
  account: string;
  currency: string;
  confirmedAt: string;
  confirmedBy: string;
}

/** 前置预付：可在后续所属包抵扣，但仅限原应付与同主体；跨主体须有效交接声明。 */
export interface Prepayment {
  id: string;
  worker: string;
  /** 预付的出资/登记主体。 */
  employer: string;
  region: Region;
  amountMinor: number;
  at: string;
  /** 预付指向的原应付收入（可空表示按主体后续包抵扣）。 */
  refEarning?: string;
  /** 申请抵扣的目标用工主体；缺省等于 employer（同主体）。跨主体时必须有 handoverRef。 */
  targetEmployer?: string;
  targetRegion?: Region;
  /** 跨主体抵扣时的有效交接声明/回执号。 */
  handoverRef?: string;
  memo?: string;
}

/** 调查结论来件：查明一笔旧主体实发的归属范围。 */
export interface InvestigationResolution {
  investigationId: string;
  transfer: string;
  verdict: 'CONFIRMED_OCCURRENCE' | 'UNRELATED' | 'DUPLICATE';
  earning?: string;
  employer?: string;
  batch?: string;
  at: string;
  approver: string;
  note?: string;
}

export interface LoadedSamples {
  people: Person[];
  assignment: Assignment[];
  agreements: Agreement[];
  schemes: Scheme[];
  allowance: AllowanceDecl[];
}

export interface ValidationIssue {
  level: 'error' | 'warning';
  code: string;
  message: string;
  ref?: string;
}
