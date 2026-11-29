---
name: gray-market
description: 源码与备份泄露、签名可逆、BOLA、后台未授权、代登录越权、支付回调伪造、余额并发、开奖可预测、上传 getshell、业务 SQLi、SSRF。 条目数 59，每条含指纹/前置条件/PoC/判定标准。
---

# 博彩包网 / 黑灰产业务面漏洞库

按下面清单挑候选，再用 read_file 读 `@fluxos/geek/skills/files/kb/gray-market/<文件名>` 拿完整 PoC。

**版本对不上就不下结论**：没反应要区分补丁、WAF、版本不在区间三种情况。

## 条目

| 文件 | 漏洞 | 严重度 |
|---|---|---|
| `admin-api-unauthenticated.md` | admin-api-unauthenticated | - |
| `admin-ip-whitelist-bypass.md` | admin-ip-whitelist-bypass | - |
| `admin-reset-any-user.md` | admin-reset-any-user | - |
| `agent-hierarchy-privilege.md` | agent-hierarchy-privilege | - |
| `api-idor-bola.md` | 无（业务逻辑） 接口越权 / BOLA（读他人订单、流水、提现） | high |
| `api-replay-nonce-missing.md` | api-replay-nonce-missing | - |
| `bet-history-idor.md` | bet-history-idor | - |
| `bet-odds-tampering.md` | bet-odds-tampering | - |
| `callback-url-ssrf.md` | callback-url-ssrf | - |
| `client-side-signature-forgery.md` | 无（实现缺陷） 前端签名 / 加密可逆（伪造请求绕过风控） | high |
| `cors-misconfig-credential.md` | cors-misconfig-credential | - |
| `coupon-code-enumeration.md` | coupon-code-enumeration | - |
| `cs-chat-export-unauth.md` | cs-chat-export-unauth | - |
| `csrf-transfer.md` | csrf-transfer | - |
| `daily-reward-farming.md` | daily-reward-farming | - |
| `db-admin-tool-exposed.md` | db-admin-tool-exposed | - |
| `druid-monitor-unauth.md` | druid-monitor-unauth | - |
| `export-file-read.md` | export-file-read | - |
| `finance-export-pii.md` | finance-export-pii | - |
| `game-vendor-api-forgery.md` | 无（实现缺陷） 三方游戏 / 视讯接口 key 泄露与回调伪造 | critical |
| `host-header-poisoning.md` | host-header-poisoning | - |
| `im-websocket-unauth.md` | im-websocket-unauth | - |
| `impersonate-switch-user.md` | impersonate-switch-user | - |
| `invite-referral-selfdealing.md` | invite-referral-selfdealing | - |
| `jwt-none-and-weak-key.md` | 无（实现缺陷） JWT 实现缺陷（alg:none / 弱密钥 / 可预测 / kid 注入） | high |
| `lottery-prng-predictable.md` | 无（实现缺陷） 开奖结果可预测（弱 PRNG / 客户端算法 / 固定种子） | critical |
| `mass-assignment-role.md` | mass-assignment-role | - |
| `member-data-enumeration.md` | member-data-enumeration | - |
| `multi-tenant-cross-site.md` | multi-tenant-cross-site | - |
| `notification-template-ssti.md` | notification-template-ssti | - |
| `oauth-redirect-uri.md` | oauth-redirect-uri | - |
| `object-storage-datastore-exposure.md` | 无（配置缺陷） 对象存储与数据存储裸露（OSS / S3 / MinIO / MySQL / MongoDB） | high |
| `operator-backend-weak-login.md` | operator-backend-weak-login | - |
| `order-status-tamper.md` | order-status-tamper | - |
| `origin-ip-leak-waf-bypass.md` | origin-ip-leak-waf-bypass | - |
| `panel-bt-1panel.md` | panel-bt-1panel | - |
| `password-reset-token-abuse.md` | password-reset-token-abuse | - |
| `payment-channel-swap.md` | payment-channel-swap | - |
| `payment-notify-forgery.md` | 无（业务逻辑） 支付回调伪造与金额篡改（资金面） | critical |
| `promotion-abuse.md` | promotion-abuse | - |
| `race-condition-balance.md` | 无（业务逻辑） 余额并发与负数（竞态 / 金额符号） | critical |
| `redis-session-forgery.md` | redis-session-forgery | - |
| `repo-config-backup-leak.md` | 无（部署缺陷） 源码 / 备份 / 配置泄露 | high |
| `report-api-unauth.md` | report-api-unauth | - |
| `ruoyi-admin-unauth.md` | 无（部署缺陷 + 实现缺陷） 若依（RuoYi）系后台默认口令 / Druid / 定时任务 RCE | critical |
| `scheduled-task-injection.md` | scheduled-task-injection | - |
| `sms-bomb-and-enum.md` | 无（业务逻辑） 短信轰炸与账号枚举（验证码面） | medium |
| `sms-code-reuse-and-bruteforce.md` | sms-code-reuse-and-bruteforce | - |
| `sourcemap-js-secret-leak.md` | sourcemap-js-secret-leak | - |
| `spring-actuator-exposure.md` | 无（配置缺陷；CVE-2022-22947 为 Gateway 特例） Spring Boot Actuator 未授权（heapdump / Jolokia / Gateway） | critical |
| `sql-injection-business-api.md` | sql-injection-business-api | - |
| `ssrf-to-internal.md` | ssrf-to-internal | - |
| `stored-xss-to-admin.md` | stored-xss-to-admin | - |
| `support-ticket-attachment-idor.md` | support-ticket-attachment-idor | - |
| `swagger-knife4j-unauth.md` | swagger-knife4j-unauth | - |
| `upload-getshell.md` | 无（实现缺陷；配合中间件解析差异） 上传点 getshell（头像 / KYC 证件 / 客服附件） | critical |
| `vip-level-escalation.md` | vip-level-escalation | - |
| `withdraw-approval-idor.md` | 无（业务逻辑） 提现审核接口越权（读他人银行卡 / 改审核状态） | critical |
| `withdraw-bankcard-swap.md` | withdraw-bankcard-swap | - |
