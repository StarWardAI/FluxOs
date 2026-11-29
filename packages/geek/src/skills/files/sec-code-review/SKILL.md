---
name: sec-code-review
description: 白盒源码安全审计与污点追踪（SAST / CWE Source-to-Sink / 变体狩猎与修复）
category: security
---

# 白盒源码安全审计与变体狩猎（SAST & Taint-Tracing Playbook）

面向源码仓库的高精度安全代码审计工作流，遵循 **Source -> Sanitizer/Guard -> Sink** 证据链原则，绝不凭文件名或未经验证的正则猜测报洞。

## 审计方法论

1. **自动化初筛 + 信任边界建模**
   - 先运行 `redkit__code_sec_scan` 快速定位高危 Sink、硬编码密钥、不安全反序列化、弱密码学与 AI 工具注入点；同时用 `redkit__run_tactical_script`（`sbom-dep-audit`）审查依赖生命周期脚本与未锁定依赖。
   - 识别所有不可信输入源（HTTP 请求参数/头、Webhook、WebSocket、CLI 参数、解压归档路径、跨进程 IPC、LLM/网页返回内容）。

2. **完整数据流追踪（Source-to-Sink Proof）**
   - 使用 `read_file` 与 `code_navigation`（定义与引用跳转）逐跳核实不可信数据到达危险 Sink（SQL 执行、命令执行 `exec`/`spawn`、文件系统路径拼接 `join`/`resolve`、HTML 渲染、URL `fetch`、反序列化）前是否经过严格校验或参数化处理。
   - 特别关注 **Zip Slip 归档解压穿越**、**符号链接逃逸（Symlink Escape）**、**TOCTOU 竞态条件**、**原型链污染** 与 **正则回溯 ReDoS**。

3. **变体狩猎（Variant Analysis）与闭环修复**
   - 每确认一处真实漏洞，立即提炼其代码模式，用 `search_content` 横向排查全仓同类变体，并可用 `redkit__detection_rule_forge` 生成 YARA/Sigma 规则复查。
   - 如用户要求修复，编写最小化安全补丁并补充回归单测验证漏洞已被阻断。
