# sdd

![sdd hero](assets/hero.png)

MCP server, CLI, and skill pack for delegating bounded jobs to external AI CLIs (`claude`, `codex`, `agy`, `gemini`, media tools) with contract-checked results, spend caps, and optional git worktree isolation.

Runs standalone as a Claude Code / AGY plugin, from scripts via the `sdd` CLI, or underneath [Omni Floor](https://github.com/ryanthedev/floor) at the software-factory layer.

## Install

```bash
/plugin marketplace add ryanthedev/rtd-claude-inn
/plugin install sdd@rtd
```

Or run locally (`bun >= 1.3.3`):

```bash
bun install
bun run sdd --help
```

## Docs

- **Tools, adapters, billing & CLI:** [docs/reference.md](docs/reference.md)
- **Usage & budget contract:** [docs/usage-contract.md](docs/usage-contract.md)
- **Orchestration & harness gotchas:** [skills/subagent-driven-development/SKILL.md](skills/subagent-driven-development/SKILL.md)
- **Video pipeline:** [skills/video-ingest/SKILL.md](skills/video-ingest/SKILL.md)
- **Multi-agent commander:** [skills/commander/SKILL.md](skills/commander/SKILL.md)
