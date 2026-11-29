---
name: sec-report
description: 安全评估报告生成、CVSS 评分与修复闭环验收（Executive + Technical Report）
category: security
---

# 安全评估报告与修复验收（CVSS & Evidence-Driven Reporting Playbook）

将零散的扫描、逆向或攻防验证结果整理为可直接用于工程修复、合规归档或管理汇报的专业报告。

## 交付规范

1. **证据真实性铁律**
   - 每一条漏洞结论必须包含：**准确位置（`file:line` 或完整请求端点）**、**成因分析（CWE 编号 + OWASP / ATT&CK 映射）**、**实际观测到的验证证据（工具输出摘要或无害复现步骤）**。未完成闭环验证的疑点必须单独归入“待进一步核实项（Needs Verification）”，严禁夸大风险等级。

2. **CVSS v3.1 / v4.0 量化定级**
   - 给出清晰的向量字符串（如 `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N`），结合实际业务上下文（是否需要前置认证、是否仅限本地回环、是否有反向代理缓解）校准真实风险优先级。

3. **结构化落盘**
   - 可调用 `redkit__run_tactical_script`（`scriptId: "pentest-report-init"`）生成标准报告骨架，再填入本次会话已核实的资产清单、漏洞详情、最小化修复补丁建议及配套的 Sigma/YARA 检测规则。
