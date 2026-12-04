# FluxOs

FluxOs is a modular TypeScript workspace of nine MIT-licensed agent runtime libraries used by [FluxAgent-TUI](https://github.com/StarWardAI/FluxAgent-TUI) and other host applications. It contains no UI application, DOM renderer, or product-specific host shell; terminal, browser, and desktop integrations are supplied through typed interfaces.

## Quick start

Requires Node.js 22.12+, npm, and ripgrep (`rg`).

```sh
git clone https://github.com/StarWardAI/FluxOs.git
cd FluxOs
npm ci
npm run verify
npm run build
npm run type-check
npm test
npm run pack:core
```

Import packages through their declared `@fluxos/*` entrypoints (for example, `@fluxos/agent-runtime`) and pass host adapters via the exported runtime interfaces. See [package architecture](docs/architecture/packages.md) for package responsibilities and dependency boundaries.

## Workspace packages

| Layer | Packages | Scope |
| --- | --- | --- |
| Core runtime libraries | `contracts`, `platform`, `models`, `tools`, `extensions`, `agent-runtime` | Types, OS/file helpers, model protocol adapters, built-in tools, MCP/Skills/hooks/plugins, and turn execution |
| Session & projection libraries | `conversations`, `profiles`, `presentation` | Event journals, conversation persistence, profile isolation/archives, and UI-independent state projections |

All nine workspace packages are MIT-licensed and built and tested independently. The workspace root is private so consumers depend on explicit `@fluxos/*` package exports rather than internal source paths.

## Configuration

Runtime configuration reads `FLUXAGENT_*` environment variables and `.fluxagent` workspace/profile directories. Profile archives use the `.fluxagent-profile` container and manifest format with integrity checks and transactional import recovery.

## License

[MIT](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/migration-origin.json](docs/migration-origin.json).
