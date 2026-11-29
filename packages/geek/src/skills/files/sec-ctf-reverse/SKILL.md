---
name: sec-ctf-reverse
description: 二进制初筛、逆向分析与 CTF 解题工程（ELF/Mach-O/PE Triage / 约束求解）
category: security
---

# 二进制分诊、逆向工程与 CTF 攻坚（Reverse & Binary Triage Playbook）

适用于二进制安全评估、固件/编译产物安全属性核验与 CTF（Reverse / Pwn / Crypto / Misc）自动化解题。

## 核心步骤

1. **零执行静态快速分诊（Safe Static Triage First）**
   - **严禁在未完成静态分诊前直接运行未知二进制文件**。
   - 第一步运行 `redkit__run_tactical_script`（`scriptId: "binary-elf-macho-triage"`，传入目标文件路径），提取文件 SHA-256、ELF/Mach-O/PE 架构与字节序、PIE/Stack Canary/Fortify 保护标志、可打印字符串、URL、Flag 线索与高危导入函数（`system`、`strcpy`、`gets`、`sprintf`、`ptrace`）。

2. **深度反汇编与符号交叉引用**
   - 调用 `redkit__arsenal_catalog` 检查宿主机逆向工具链（macOS `otool -tvV`、`nm`、`strings`、`lldb`；Linux/跨平台 `objdump -d -M intel`、`readelf -a`、`radare2`/`r2`、`python3`）。
   - 定位 `main` / 入口点、字符串交叉引用、校验比较分支与自定义密码学常量（如 AES S-Box `0x63, 0x7c`、TEA delta `0x9e3779b9`、CRC 多项式 `0xedb88320`）。

3. **确定性脚本求解验证**
   - 将逆向还原出的变换逻辑转化为可独立运行的 Node.js 或 Python 求解脚本（如逆变换、模运算求逆、字节流重组或 Z3 约束求解），运行并验证输出满足全部校验条件。
