---
name: linux-priv
description: PwnKit、Dirty Pipe、Baron Samedit、fs_context、GameOver(lay)、nf_tables、overlayfs、sudoedit。 条目数 11，每条含指纹/前置条件/PoC/判定标准。
---

# Linux 本地提权 CVE 库

按下面清单挑候选，再用 read_file 读 `@fluxos/geek/skills/files/kb/linux-priv/<文件名>` 拿完整 PoC。

**版本对不上就不下结论**：没反应要区分补丁、WAF、版本不在区间三种情况。

## 条目

| 文件 | 漏洞 | 严重度 |
|---|---|---|
| `cve-2021-3156-baron-samedit.md` | CVE-2021-3156 Baron Samedit（sudo 堆溢出提权） | high |
| `cve-2021-3493-ubuntu-overlayfs.md` | cve-2021-3493-ubuntu-overlayfs | - |
| `cve-2021-4034-pwnkit.md` | CVE-2021-4034 PwnKit（polkit pkexec 本地提权） | high |
| `cve-2022-0185-fs-context-overflow.md` | CVE-2022-0185 fs_context 堆溢出提权（legacy_parse_param） | high |
| `cve-2022-0847-dirtypipe.md` | CVE-2022-0847 Dirty Pipe（页缓存写覆盖提权） | high |
| `cve-2023-0386-overlayfs.md` | CVE-2023-0386 overlayfs copy-up 权限绕过提权 | high |
| `cve-2023-22809-sudo-edit.md` | cve-2023-22809-sudo-edit | - |
| `cve-2023-2640-gameoverlay.md` | CVE-2023-2640 / CVE-2023-32629 Ubuntu overlayfs 权限提升（GameOver(lay)） | high |
| `cve-2023-32233-nftables.md` | cve-2023-32233-nftables | - |
| `cve-2024-0582-io-uring-uaf.md` | cve-2024-0582-io-uring-uaf | - |
| `cve-2024-1086-nftables.md` | CVE-2024-1086 nf_tables 释放后重用提权 | high |
