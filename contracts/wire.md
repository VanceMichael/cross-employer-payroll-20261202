# 发薪与申报来件
到账清单以 bank.csv 交换。付款受理编号是 batch 内的 transfer。SENT、ACCEPTED、PAID、REFUSED、REVERSED 均是独立事实。更正使用 ref 指向原款，工资条的支付日以 PAID 的发生日期为准。期末可有部分待定。纳税机关接收 periods.ndjson，key 是该机关的申报号。部分接纳指 lineRef 子集，新申报必须能查原期和原部分确认记录；因更正补交的新收入应形成附原关联的新来件。共同额度由交接 declaration 及后续确认约束，对端互相独立。
