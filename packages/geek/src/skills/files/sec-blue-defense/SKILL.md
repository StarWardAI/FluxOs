---
name: sec-blue-defense
description: 蓝队应急响应、日志威胁狩猎与检测规则工程（DFIR / IoC / Sigma & YARA）
category: security
---

# 蓝队威胁狩猎与应急响应（DFIR & Detection Engineering Playbook）

融合 **MITRE ATT&CK**、**NIST SP 800-61 应急响应生命周期** 与 **Sigma / YARA 检测工程** 的蓝队与紫队实战指南。

## 核心流程

1. **日志快速研判与失陷指标（IoC）提取**
   - 使用 `redkit__log_threat_hunt` 分析 Web 访问日志（Nginx/Apache/ALB）、SSH/认证日志、容器/应用日志，自动识别 SQLi、XSS、目录穿越、命令注入、Log4Shell JNDI、云元数据 SSRF 与暴力破解峰值，聚合高频源 IP、CVE 编号与 SHA-256 哈希。
   - 若存在抓包导出或 HAR 流量记录，运行 `redkit__run_tactical_script`（`pcap-netflow-lite`）定位凭据泄漏与异常外联端点。

2. **攻击链时间线还原（MITRE ATT&CK Mapping）**
   - 按 `Initial Access -> Execution -> Persistence -> Privilege Escalation -> Credential Access -> Lateral Movement -> Exfiltration` 串联日志证据，区分自动化扫描噪音与真实成功利用（例如结合 HTTP 状态码 200/500、响应包大小突变与后续子进程/外联行为）。

3. **检测规则锻造与回归验证（Purple Team）**
   - 调用 `redkit__detection_rule_forge` 生成标准化 **Sigma** 日志规则、**YARA** 文件狩猎规则或 **Nuclei** 安全验证模板，并通过 `testPath` 在工作区样本上验证命中率与误报边界。
   - 给出分级处置方案：立即止血隔离（Containment） -> 根因清除（Eradication） -> 加固与监控上线（Hardening）。
