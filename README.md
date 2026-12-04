# FluxOs

FluxOs is the MIT-licensed Agent infrastructure powering the independent [FluxAgent](https://github.com/StarWardAI/FluxAgent) Apache-2.0 desktop product. It is an independent npm workspace, with no Desktop application, workbench assembly, DOM renderer, remote-control product or product Git history.

## Quick start

Node.js 22.12+, npm and ripgrep are required.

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

Consumers import declared `@fluxos/*` entrypoints, such as `@fluxos/agent-runtime`. Inject browser, computer and terminal adapters through the core interfaces.

See [package architecture](docs/architecture/packages.md) for package ownership, the direct dependency graph and lifecycle boundaries. This documentation is part of the independent core repository and does not require a product checkout.

## Product boundary

| MIT FluxOs kernel | Apache-2.0 FluxAgent product |
| --- | --- |
| contracts, platform, models, tools, extensions, agent-runtime, geek | Electron application, standalone TUI client and native browser/computer/terminal adapters |
| conversations, profiles, presentation | workbench assembly, DOM renderer, remote protocol, desktop UI and product services |

All ten core packages are MIT licensed, publishable, independently built and tested. The workspace root is private to npm so consumers use the domain package APIs. FluxAgent is maintained in separate public Apache-2.0 repositories and depends on these packages; this repository does not depend on FluxAgent.

## Compatibility

Runtime configuration uses `FLUXAGENT_*` and `.fluxagent` only. Before launch, code and development data move directly to the current format, without old aliases, fallback readers or runtime migration layers. The assistant identifies itself as FluxAgent; FluxOs is its execution kernel.

Profile archives use the current `.fluxagent-profile` extension and current container/manifest contract. Corruption checks and transactional recovery remain current functionality; development-era aliases and runtime migrations are not maintained.

Runtime response mode begins as chat and promotes to task when actual tools are dispatched. No extra model classification round is required.

## License and contribution

[MIT](LICENSE). Existing notices and author attribution are preserved. See [contribution policy](CONTRIBUTING.md). Product integration tests remain in the separate FluxAgent repository. [Migration origin](docs/migration-origin.json) records the source baseline used to create this independent repository.
