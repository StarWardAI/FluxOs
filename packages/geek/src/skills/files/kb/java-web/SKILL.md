---
name: java-web
description: Confluence、Jenkins、TeamCity、Solr、Tomcat、Struts2、ActiveMQ、WebLogic 的 PoC 与判据。 条目数 22，每条含指纹/前置条件/PoC/判定标准。
---

# Java Web / CI / 中间件 CVE 库

按下面清单挑候选，再用 read_file 读 `@fluxos/geek/skills/files/kb/java-web/<文件名>` 拿完整 PoC。

**版本对不上就不下结论**：没反应要区分补丁、WAF、版本不在区间三种情况。

## 条目

| 文件 | 漏洞 | 严重度 |
|---|---|---|
| `cve-2017-12615-tomcat-put.md` | cve-2017-12615-tomcat-put | - |
| `cve-2019-17558-solr-velocity.md` | CVE-2019-17558 Apache Solr Velocity 模板注入 RCE | high |
| `cve-2019-2725-weblogic-async.md` | cve-2019-2725-weblogic-async | - |
| `cve-2020-14882-weblogic-console.md` | cve-2020-14882-weblogic-console | - |
| `cve-2020-1938-tomcat-ajp-ghostcat.md` | CVE-2020-1938 Tomcat AJP 文件读取 / 包含（Ghostcat） | critical |
| `cve-2021-25646-druid-rce.md` | cve-2021-25646-druid-rce | - |
| `cve-2021-26084-confluence-ognl-preauth.md` | CVE-2021-26084 Confluence 未授权 OGNL 注入（pre-auth，ENCODED_TOKEN） | critical |
| `cve-2022-22947-gateway-spel.md` | cve-2022-22947-gateway-spel | - |
| `cve-2022-22963-spring-cloud-function.md` | cve-2022-22963-spring-cloud-function | - |
| `cve-2022-26134-confluence-ognl.md` | CVE-2022-26134 Confluence 未授权 OGNL 注入（Confluence OGNL RCE） | critical |
| `cve-2023-22515-confluence-admin.md` | cve-2023-22515-confluence-admin | - |
| `cve-2023-22518-confluence-setup-restore.md` | CVE-2023-22518 Confluence 未授权恢复导致管理员接管 | critical |
| `cve-2023-22527-confluence-ssti.md` | CVE-2023-22527 Confluence 模板注入 RCE（text-inline.vm） | critical |
| `cve-2023-27350-papercut-setup-bypass.md` | cve-2023-27350-papercut-setup-bypass | - |
| `cve-2023-42793-teamcity-auth-bypass.md` | CVE-2023-42793 TeamCity 认证绕过 → 管理员令牌 → RCE | critical |
| `cve-2023-46604-activemq-openwire.md` | CVE-2023-46604 Apache ActiveMQ OpenWire 反序列化 RCE | critical |
| `cve-2023-50164-struts2-s2-066.md` | CVE-2023-50164 Struts2 文件上传路径穿越（S2-066） | critical |
| `cve-2023-7028-gitlab-takeover.md` | cve-2023-7028-gitlab-takeover | - |
| `cve-2024-23897-jenkins-file-read.md` | CVE-2024-23897 Jenkins CLI 任意文件读取 | high |
| `cve-2024-27198-teamcity-bypass.md` | cve-2024-27198-teamcity-bypass | - |
| `cve-2024-38856-ofbiz-unauth-rce.md` | cve-2024-38856-ofbiz-unauth-rce | - |
| `cve-2024-53677-struts2-s2-067.md` | cve-2024-53677-struts2-s2-067 | - |
