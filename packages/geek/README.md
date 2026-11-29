# `@fluxos/geek`

FluxOs Geek Mode (`RED CHAT`) tactical security & systems engineering kernel module.

Provides:
- Immutable session flavor identity (`red-<uuid>`) so Geek Mode sessions can only be created fresh (`/new red chat`) and never toggled mid-session.
- `redkit` in-process kernel MCP toolbelt (`redkit__arsenal_catalog`, `redkit__cyber_codec`, `redkit__code_sec_scan`, `redkit__http_security_audit`, `redkit__recon_probe`, `redkit__log_threat_hunt`, `redkit__detection_rule_forge`, `redkit__run_tactical_script`).
- 5 zero-dependency tactical scripts (`env-attack-surface`, `sbom-dep-audit`, `binary-elf-macho-triage`, `pcap-netflow-lite`, `pentest-report-init`).
- 8 structured `SKILL.md` playbooks aligned with OWASP WSTG/ASVS/LLM-Top-10, MITRE ATT&CK, PTES, DFIR, Sigma/YARA, and CTF/Reverse Engineering.
- Initial Geek Mode guidance system prompt injection.
