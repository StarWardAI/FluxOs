---
name: exchange-ad
description: ProxyLogon、ProxyShell、ProxyNotShell、ViewState、Zerologon、noPac、AD CS ESC、PrintNightmare、MS17-010、Follina。 条目数 14，每条含指纹/前置条件/PoC/判定标准。
---

# Exchange 与 Windows/AD CVE 库

按下面清单挑候选，再用 read_file 读 `@fluxos/geek/skills/files/kb/exchange-ad/<文件名>` 拿完整 PoC。

**版本对不上就不下结论**：没反应要区分补丁、WAF、版本不在区间三种情况。

## 条目

| 文件 | 漏洞 | 严重度 |
|---|---|---|
| `adcs-esc1-esc8.md` | 无单一 CVE（Certified Pre-Owned） AD CS 证书滥用（ESC1 / ESC8 等） | critical |
| `cve-2017-0144-eternalblue.md` | CVE-2017-0144 EternalBlue（MS17-010 SMBv1 远程溢出） | critical |
| `cve-2020-0688-exchange-viewstate.md` | CVE-2020-0688 Exchange ViewState 反序列化（静态 machineKey） | critical |
| `cve-2020-1472-zerologon.md` | CVE-2020-1472 Zerologon（Netlogon 密钥置零 → 域控接管） | critical |
| `cve-2021-26855-proxylogon.md` | CVE-2021-26855 Exchange ProxyLogon（SSRF + 任意文件写入 → RCE） | critical |
| `cve-2021-34473-proxyshell.md` | CVE-2021-34473 Exchange ProxyShell（三个洞串联 → RCE） | critical |
| `cve-2021-34527-printnightmare.md` | CVE-2021-34527 PrintNightmare（打印后台服务任意 DLL 加载） | critical |
| `cve-2021-42287-nopac.md` | CVE-2021-42287 / CVE-2021-42278 noPac（sAMAccountName 伪装 + 无 PAC 票据 → 域管） | critical |
| `cve-2021-42321-exchange-deser.md` | cve-2021-42321-exchange-deser | - |
| `cve-2022-30190-follina.md` | cve-2022-30190-follina | - |
| `cve-2022-41040-proxynotshell.md` | CVE-2022-41040 / CVE-2022-41082 Exchange ProxyNotShell（SSRF + PowerShell 远程） | critical |
| `cve-2024-21410-exchange-ntlm-relay.md` | cve-2024-21410-exchange-ntlm-relay | - |
| `cve-2024-21413-outlook-monikerlink.md` | cve-2024-21413-outlook-monikerlink | - |
| `cve-2024-45519-zimbra-postjournal.md` | cve-2024-45519-zimbra-postjournal | - |
