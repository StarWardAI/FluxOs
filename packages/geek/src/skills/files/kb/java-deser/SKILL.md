---
name: java-deser
description: Log4Shell、Spring4Shell、S2-045、WebLogic T3、Fastjson autoType、ECDSA 空签名。 条目数 9，每条含指纹/前置条件/PoC/判定标准。
---

# Java 反序列化与表达式注入 CVE 库

按下面清单挑候选，再用 read_file 读 `@fluxos/geek/skills/files/kb/java-deser/<文件名>` 拿完整 PoC。

**版本对不上就不下结论**：没反应要区分补丁、WAF、版本不在区间三种情况。

## 条目

| 文件 | 漏洞 | 严重度 |
|---|---|---|
| `cve-2015-4852-weblogic-t3.md` | CVE-2015-4852 WebLogic T3 反序列化（CommonsCollections） | critical |
| `cve-2016-4437-shiro-rememberme.md` | cve-2016-4437-shiro-rememberme | - |
| `cve-2017-10271-weblogic-wls-wsat.md` | CVE-2017-10271 WebLogic wls-wsat XMLDecoder 反序列化 RCE | critical |
| `cve-2017-5638-struts2-s2-045.md` | CVE-2017-5638 Struts2 S2-045 Content-Type OGNL 注入 | critical |
| `cve-2021-44228-log4shell.md` | CVE-2021-44228 Apache Log4j2 JNDI 注入（Log4Shell） | critical |
| `cve-2022-1471-snakeyaml.md` | cve-2022-1471-snakeyaml | - |
| `cve-2022-21449-psychic-signatures.md` | CVE-2022-21449 Java ECDSA 空签名绕过（Psychic Signatures） | high |
| `cve-2022-22965-spring4shell.md` | CVE-2022-22965 Spring Framework 数据绑定 RCE（Spring4Shell） | critical |
| `cve-2022-25845-fastjson-autotype.md` | CVE-2022-25845 Fastjson autoType 反序列化 RCE | high |
