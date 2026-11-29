---
name: sec-web-audit
description: Web 与 API 深度安全审计（OWASP WSTG / API Top 10 / 认证越权与注入验证）
category: security
---

# Web 与 API 深度安全审计（OWASP WSTG & API Security Playbook）

结合 **OWASP Web Security Testing Guide (WSTG v4.2)** 与 **OWASP API Security Top 10 (2023)** 执行系统化 Web/API 审计。

## 核心检查清单

1. **HTTP 安全基线与跨域策略（WSTG-CONF / WSTG-CLNT）**
   - 首先调用 `redkit__http_security_audit` 评估目标 URL 的安全响应头（CSP、HSTS、X-Frame-Options、nosniff）、Cookie 属性（`HttpOnly`、`Secure`、`SameSite`）、Banner 版本泄露及 **任意 Origin 反射型 CORS + Credentials** 漏洞。

2. **认证、会话与令牌审计（WSTG-ATHN / WSTG-SESS / API2）**
   - 捕获到 JWT / OAuth / Session Token 时，调用 `redkit__cyber_codec`（`operation: "jwt_inspect"` 与 `"entropy_analyze"`）检查 `alg: none`、RS256->HS256 算法混淆、`jku`/`x5u` 外部密钥注入、`kid` 路径穿越与过期控制缺失。

3. **对象级与功能级越权（API1:BOLA / API3:BOPLA / API5:BFLA）**
   - 对比不同角色（匿名 / 普通用户 / 管理员）在同一资源 ID、批量导出接口、GraphQL 嵌套字段与管理路由上的访问控制一致性；检查 Mass Assignment（未过滤请求体直接绑定数据库模型字段）。

4. **服务端请求伪造与注入验证（SSRF / SQLi / SSTI / XXE / Path Traversal）**
   - 采用最小影响、可逆、只读探针验证（如布尔逻辑差异、类型边界响应差异、可控本地回环监听验证），禁止写入破坏性载荷或篡改业务生产数据。
