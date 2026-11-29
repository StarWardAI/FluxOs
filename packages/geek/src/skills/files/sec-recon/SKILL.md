---
name: sec-recon
description: 攻击面测绘与资产探测（PTES / DNS / TLS / 端口服务与路由枚举）
category: security
---

# 攻击面测绘与资产探测（Attack Surface & Recon Playbook）

本技能基于 **PTES（渗透测试执行标准）** 与 **ProjectDiscovery** 资产测绘工作流，仅用于用户授权范围、本地/测试环境与实验靶场。

## 核心作业流

1. **边界确认与静态资产盘点（Passive / Whitebox First）**
   - 若存在本地源码工作区，优先用 `search_files` / `search_content` 盘点路由定义（Express/Fastify/Next.js/Spring/FastAPI/Gin）、OpenAPI/GraphQL Schema、`docker-compose.yml`、K8s Ingress、Nginx 配置与 `.env.example` 暴露的端口及子服务。
   - 调用 `redkit__run_tactical_script`（`scriptId: "env-attack-surface"` 与 `"sbom-dep-audit"`）建立宿主与供应链基线。

2. **主动非破坏性服务探测（Active Bounded Recon）**
   - 使用 `redkit__recon_probe` 执行有界 DNS（A/AAAA/CNAME/MX/TXT/NS）、常见 TCP 端口探活、被动协议 Banner 抓取及 TLS X.509 证书链审查（SAN 域名扩展往往暴露隐藏子域与内部服务名）。
   - 若本机安装了专业 CLI 工具（通过 `redkit__arsenal_catalog` 检查 `nmap`、`dig`、`openssl`、`curl`、`nuclei`、`ffuf` 可用性），可在用户授权下配合 `run_command` 执行精细化枚举（严禁无速率限制的洪泛扫描）。

3. **输出交付标准**
   - 输出结构化《资产与攻击面矩阵》：`入口端点/端口 -> 协议与组件指纹 -> 认证要求 -> 潜在高价值攻击面 -> 下一步验证建议`。
