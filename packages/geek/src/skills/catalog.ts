import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { LoadedSkill } from '@fluxos/extensions/skills/loader'

export interface GeekSkillSpec {
  id: string
  name: string
  command: string
  description: string
  relativeAssetPath: string
}

export const GEEK_SKILL_SPECS: readonly GeekSkillSpec[] = [
  {
    id: 'sec-recon',
    name: '攻击面测绘与资产探测',
    command: '/sec-recon',
    description: '攻击面测绘与资产探测（PTES / DNS / TLS / 端口服务与路由枚举）',
    relativeAssetPath: './files/sec-recon/SKILL.md',
  },
  {
    id: 'sec-web-audit',
    name: 'Web 与 API 深度安全审计',
    command: '/sec-web-audit',
    description: 'Web 与 API 深度安全审计（OWASP WSTG / API Top 10 / 认证越权与注入验证）',
    relativeAssetPath: './files/sec-web-audit/SKILL.md',
  },
  {
    id: 'sec-code-review',
    name: '白盒源码安全审计与污点追踪',
    command: '/sec-code-review',
    description: '白盒源码安全审计与污点追踪（SAST / CWE Source-to-Sink / 变体狩猎与修复）',
    relativeAssetPath: './files/sec-code-review/SKILL.md',
  },
  {
    id: 'sec-blue-defense',
    name: '蓝队应急响应与检测工程',
    command: '/sec-blue-defense',
    description: '蓝队应急响应、日志威胁狩猎与检测规则工程（DFIR / IoC / Sigma & YARA）',
    relativeAssetPath: './files/sec-blue-defense/SKILL.md',
  },
  {
    id: 'sec-crypto-codec',
    name: '密码学审计与编码逆向',
    command: '/sec-crypto-codec',
    description: '密码学审计、多层编码逆向与协议令牌分析（CyberCodec / JWT / TLS / KDF）',
    relativeAssetPath: './files/sec-crypto-codec/SKILL.md',
  },
  {
    id: 'sec-ctf-reverse',
    name: '二进制分诊与逆向工程',
    command: '/sec-ctf-reverse',
    description: '二进制初筛、逆向分析与 CTF 解题工程（ELF/Mach-O/PE Triage / 约束求解）',
    relativeAssetPath: './files/sec-ctf-reverse/SKILL.md',
  },
  {
    id: 'sec-llm-redteam',
    name: 'AI Agent 与 MCP 安全审计',
    command: '/sec-llm-redteam',
    description: 'AI Agent、提示词注入与 MCP 工具链安全审计（OWASP LLM Top 10 / ASI）',
    relativeAssetPath: './files/sec-llm-redteam/SKILL.md',
  },
  {
    id: 'sec-report',
    name: '安全评估报告与 CVSS 定级',
    command: '/sec-report',
    description: '安全评估报告生成、CVSS 评分与修复闭环验收（Executive + Technical Report）',
    relativeAssetPath: './files/sec-report/SKILL.md',
  },
  // ── 漏洞情报与 PoC 知识库（CVE / PoC Corpus，装载自本地安全知识库包）────────
  {
    id: 'kb-triage',
    name: '漏洞分诊方法论与 PoC 取证规范',
    command: '/kb-triage',
    description: '资产指纹映射流程、PoC 无损验证与证据链留存规范、CVSS v3.1 定级与审计报告标准',
    relativeAssetPath: './files/kb/triage/SKILL.md',
  },
  {
    id: 'kb-java-web',
    name: 'Java Web 与企业中间件 CVE 知识库',
    command: '/kb-java-web',
    description: 'Confluence / Jenkins / TeamCity / Solr / Tomcat AJP / Struts2 / ActiveMQ / WebLogic 漏洞指纹与判据',
    relativeAssetPath: './files/kb/java-web/SKILL.md',
  },
  {
    id: 'kb-java-deser',
    name: 'Java 反序列化与表达式注入 CVE 知识库',
    command: '/kb-java-deser',
    description: 'Log4Shell / Spring4Shell / S2-045 / WebLogic T3 / Fastjson autoType / JWS 空签名利用链与判据',
    relativeAssetPath: './files/kb/java-deser/SKILL.md',
  },
  {
    id: 'kb-edge-device',
    name: '网络边界网关与远程接入设备 CVE 知识库',
    command: '/kb-edge-device',
    description: 'PAN-OS / Ivanti / Pulse Secure / Citrix NetScaler / FortiOS / F5 iControl-TMUI / CheckPoint / GoAnywhere',
    relativeAssetPath: './files/kb/edge-device/SKILL.md',
  },
  {
    id: 'kb-exchange-ad',
    name: 'Exchange 与 Active Directory 域控 CVE 知识库',
    command: '/kb-exchange-ad',
    description: 'ProxyLogon / ProxyShell / ProxyNotShell / ViewState / Zerologon / noPac / AD CS ESC / PrintNightmare / MS17-010',
    relativeAssetPath: './files/kb/exchange-ad/SKILL.md',
  },
  {
    id: 'kb-web-cms',
    name: 'Web 服务端运行时与主流 CMS CVE 知识库',
    command: '/kb-web-cms',
    description: 'PHP-FPM / PHP-CGI / Apache httpd / Drupalgeddon2 / ThinkPHP / vBulletin / Joomla / PHPUnit 远程执行判据',
    relativeAssetPath: './files/kb/web-cms/SKILL.md',
  },
  {
    id: 'kb-linux-priv',
    name: 'Linux 内核与系统组件本地提权 CVE 知识库',
    command: '/kb-linux-priv',
    description: 'PwnKit / Dirty Pipe / Baron Samedit / fs_context / GameOver(lay) / nf_tables / OverlayFS / sudoedit',
    relativeAssetPath: './files/kb/linux-priv/SKILL.md',
  },
  {
    id: 'kb-cloud-container',
    name: '云原生容器逃逸与基础设施 CVE 知识库',
    command: '/kb-cloud-container',
    description: 'runc / cgroups / Docker Engine API / Redis 未授权 / Nacos / VMware vCenter / Workspace ONE',
    relativeAssetPath: './files/kb/cloud-container/SKILL.md',
  },
  {
    id: 'kb-gray-market',
    name: '高危业务逻辑与协议状态机漏洞知识库',
    command: '/kb-gray-market',
    description: 'BOLA 越权 / 签名可逆与重放 / 身份伪造 / 支付回调欺骗 / 并发条件竞争 / PRNG 可预测 / 任意上传 / 业务层注入',
    relativeAssetPath: './files/kb/gray-market/SKILL.md',
  },
]

function stripFrontmatter(raw: string): string {
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/)
  return (match ? match[1]! : raw).trim()
}

export function loadGeekSkills(): LoadedSkill[] {
  return GEEK_SKILL_SPECS.map(spec => {
    const filePath = fileURLToPath(new URL(spec.relativeAssetPath, import.meta.url))
    const rawContent = existsSync(filePath)
      ? readFileSync(filePath, 'utf8')
      : `# ${spec.name}\n\n${spec.description}`
    return {
      id: spec.id,
      name: spec.name,
      command: spec.command,
      description: spec.description,
      category: 'custom',
      systemPrompt: stripFrontmatter(rawContent),
      source: 'system',
      filePath,
      rawContent,
    }
  })
}
