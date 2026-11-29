---
name: web-cms
description: Drupalgeddon2、PHP-FPM、PHP-CGI Windows、ThinkPHP、vBulletin、Apache httpd、Joomla、PHPUnit。 条目数 19，每条含指纹/前置条件/PoC/判定标准。
---

# PHP / Python / Node 站点与 CMS CVE 库

按下面清单挑候选，再用 read_file 读 `@fluxos/geek/skills/files/kb/web-cms/<文件名>` 拿完整 PoC。

**版本对不上就不下结论**：没反应要区分补丁、WAF、版本不在区间三种情况。

## 条目

| 文件 | 漏洞 | 严重度 |
|---|---|---|
| `command-injection.md` | command-injection | - |
| `cve-2017-9841-phpunit.md` | cve-2017-9841-phpunit | - |
| `cve-2018-7600-drupalgeddon2.md` | CVE-2018-7600 Drupal 表单 API 远程代码执行（Drupalgeddon2） | critical |
| `cve-2019-11043-phpfpm-underflow.md` | CVE-2019-11043 PHP-FPM 路径信息下溢 RCE | critical |
| `cve-2019-16759-vbulletin.md` | CVE-2019-16759 vBulletin widget 配置代码执行 | critical |
| `cve-2021-3129-laravel-ignition.md` | cve-2021-3129-laravel-ignition | - |
| `cve-2021-41773-apache-path-traversal.md` | CVE-2021-41773 / CVE-2021-42013 Apache HTTP Server 路径穿越 / CGI RCE | critical |
| `cve-2023-23752-joomla-config-leak.md` | CVE-2023-23752 Joomla 未授权配置泄露（API） | medium |
| `cve-2023-6553-backup-migration-rce.md` | cve-2023-6553-backup-migration-rce | - |
| `cve-2024-25600-bricks-rce.md` | cve-2024-25600-bricks-rce | - |
| `cve-2024-27956-wp-automatic-sqli.md` | cve-2024-27956-wp-automatic-sqli | - |
| `cve-2024-4577-phpcgi-windows.md` | CVE-2024-4577 PHP-CGI Windows 参数注入（best-fit 编码） | critical |
| `lfi-to-rce.md` | lfi-to-rce | - |
| `nginx-alias-traversal.md` | nginx-alias-traversal | - |
| `php-object-injection.md` | php-object-injection | - |
| `sqli-union-error.md` | sqli-union-error | - |
| `ssti-rce.md` | ssti-rce | - |
| `thinkphp5-rce.md` | CVE-2018-20062（同族 CVE-2019-9082 等） ThinkPHP 5.x 方法注入 / 路由 RCE | critical |
| `xxe-file-read.md` | xxe-file-read | - |
