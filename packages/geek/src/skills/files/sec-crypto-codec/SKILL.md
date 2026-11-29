---
name: sec-crypto-codec
description: 密码学审计、多层编码逆向与协议令牌分析（CyberCodec / JWT / TLS / KDF）
category: security
---

# 应用密码学与多层编码解构（Applied Crypto & Codec Playbook）

面向混淆载荷还原、协议令牌安全评估与密码学实现缺陷审计。

## 关键技术工作流

1. **多层编码与混淆流解构**
   - 首先用 `redkit__cyber_codec` 的 `entropy_analyze` 测算香农熵（Shannon Entropy）与格式指纹：
     - 熵 `> 7.5 bits/byte`：加密密文、压缩流（gzip/zlib）或真随机数；
     - 熵 `5.2 ~ 6.5 bits/byte`：Base64 / Base64URL / Hex 等编码层；
     - 熵 `< 4.8 bits/byte`：明文脚本、配置或单字节/短密钥 XOR 混淆。
   - 利用 `redkit__cyber_codec` 的多步 `pipeline` 串联 `url_decode -> base64_decode -> xor_hex -> html_decode` 等步骤一次性剥离多层封装。

2. **令牌与会话协议安全审查**
   - 使用 `jwt_inspect` 解构 JWT Header/Payload，重点核查签名校验绕过、非对称公钥被当作 HMAC 密钥（Algorithm Confusion）、弱共享密钥、缺少 `aud`/`iss`/`exp` 校验以及敏感信息明文存放在 Payload 中。

3. **密码学实现红线检查**
   - 对称加密：禁止 ECB 模式；GCM/CTR 严禁 Nonce/IV 复用；CBC 必须配合 Encrypt-then-MAC 防范 Padding Oracle（CWE-649）。
   - 口令存储：严禁裸 MD5/SHA-1/SHA-256；必须采用带随机盐的 Argon2id、scrypt 或 bcrypt。
   - 随机数与比较：安全令牌严禁使用 `Math.random()` / `random.random()`；签名与 MAC 校验必须使用常量时间比较（`crypto.timingSafeEqual`）防范时序侧信道。
