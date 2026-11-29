---
name: cloud-container
description: runc、cgroups、Docker API、Redis 未授权、Nacos、vCenter、Workspace ONE。 条目数 14，每条含指纹/前置条件/PoC/判定标准。
---

# 云原生 / 虚拟化 / 中间件 CVE 库

按下面清单挑候选，再用 read_file 读 `@fluxos/geek/skills/files/kb/cloud-container/<文件名>` 拿完整 PoC。

**版本对不上就不下结论**：没反应要区分补丁、WAF、版本不在区间三种情况。

## 条目

| 文件 | 漏洞 | 严重度 |
|---|---|---|
| `cve-2019-7238-nexus-rce.md` | cve-2019-7238-nexus-rce | - |
| `cve-2019-9193-postgres.md` | cve-2019-9193-postgres | - |
| `cve-2021-21972-vcenter-upload.md` | cve-2021-21972-vcenter-upload | - |
| `cve-2021-29441-nacos.md` | CVE-2021-29441 Nacos 认证绕过（User-Agent 白名单） | critical |
| `cve-2021-43798-grafana-file-read.md` | cve-2021-43798-grafana-file-read | - |
| `cve-2022-0492-cgroup-release-agent.md` | CVE-2022-0492 cgroups release_agent 容器逃逸 | high |
| `cve-2022-22954-workspace-one-ssti.md` | cve-2022-22954-workspace-one-ssti | - |
| `cve-2023-27532-veeam-credential-dump.md` | cve-2023-27532-veeam-credential-dump | - |
| `cve-2024-21626-runc-leaky-vessels.md` | CVE-2024-21626 runc 文件描述符泄露逃逸（Leaky Vessels） | critical |
| `cve-2024-37085-esxi-auth-bypass.md` | cve-2024-37085-esxi-auth-bypass | - |
| `cve-2024-40711-veeam-rce.md` | cve-2024-40711-veeam-rce | - |
| `docker-api-2375.md` | 无 CVE（配置缺陷） Docker Remote API 未授权（直接拿宿主） | critical |
| `mongodb-unauth.md` | mongodb-unauth | - |
| `redis-unauth.md` | 无单一 CVE（CVE-2022-0543 为 Debian 特例） Redis 未授权（写文件 / 模块加载 / 主从复制） | critical |
