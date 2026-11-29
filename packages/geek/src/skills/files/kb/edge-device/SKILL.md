---
name: edge-device
description: PAN-OS、Ivanti、Pulse Secure、Citrix、FortiOS、F5 iControl/TMUI、CheckPoint、GoAnywhere。 条目数 16，每条含指纹/前置条件/PoC/判定标准。
---

# 边界设备与远程运维 CVE 库

按下面清单挑候选，再用 read_file 读 `@fluxos/geek/skills/files/kb/edge-device/<文件名>` 拿完整 PoC。

**版本对不上就不下结论**：没反应要区分补丁、WAF、版本不在区间三种情况。

## 条目

| 文件 | 漏洞 | 严重度 |
|---|---|---|
| `cve-2018-13379-fortinet-fortios.md` | CVE-2018-13379 FortiOS SSL VPN 路径穿越（凭据读取） | critical |
| `cve-2019-11510-pulse-secure-file-read.md` | CVE-2019-11510 Pulse Secure 任意文件读取（凭据与会话） | critical |
| `cve-2019-19781-citrix-path-traversal.md` | CVE-2019-19781 Citrix ADC 路径穿越 → 模板注入 RCE | critical |
| `cve-2020-12812-fortios-2fa-case-bypass.md` | CVE-2020-12812 FortiOS SSL VPN 双因素绕过（用户名大小写） | high |
| `cve-2020-5902-f5-tmui.md` | cve-2020-5902-f5-tmui | - |
| `cve-2021-22986-f5-icontrol.md` | CVE-2021-22986 F5 iControl REST 未授权 RCE（2021 变体） | critical |
| `cve-2022-1388-f5-icontrol.md` | CVE-2022-1388 F5 BIG-IP iControl REST 认证绕过 → 命令执行 | critical |
| `cve-2022-40684-fortios-auth-bypass.md` | CVE-2022-40684 FortiOS / FortiProxy 管理面认证绕过（假 Forwarded 头） | critical |
| `cve-2023-35078-ivanti-epmm-auth-bypass.md` | cve-2023-35078-ivanti-epmm-auth-bypass | - |
| `cve-2023-46805-2024-21887-ivanti.md` | CVE-2023-46805 / CVE-2024-21887 Ivanti Connect Secure 认证绕过 + 命令注入（串联） | critical |
| `cve-2023-48788-forticlient-ems-sqli.md` | cve-2023-48788-forticlient-ems-sqli | - |
| `cve-2024-0012-panos-auth-bypass.md` | cve-2024-0012-panos-auth-bypass | - |
| `cve-2024-0204-goanywhere-auth-bypass.md` | cve-2024-0204-goanywhere-auth-bypass | - |
| `cve-2024-24919-checkpoint-quantum.md` | cve-2024-24919-checkpoint-quantum | - |
| `cve-2024-3400-panos-globalprotect.md` | CVE-2024-3400 PAN-OS GlobalProtect 命令注入 | critical |
| `cve-2024-47575-fortimanager-fortijump.md` | cve-2024-47575-fortimanager-fortijump | - |
