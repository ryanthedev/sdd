# sdd

![sdd hero](assets/hero.png)

MCP server, CLI, and skill pack for delegating bounded jobs to external AI CLIs (`claude`, `codex`, `agy`, media tools) with contract-checked results, quota routing, and optional git worktree isolation. Each harness enforces its own configured permissions and native sandbox (SDD emits no permission-bypass flags; the former `readOnly` mode was removed and obsolete requests fail with `read_only_removed`; failed permission denials name the denied tool/permission and available paths in the summary).

Manage named accounts with `sdd account` (`add --login`, `set --plan/--capacity`, `status --view capacity|routing`), route by task profile (`fast`, `review`, `code`, …), attach images, audio, and video, ask metered decision models (`gemini-decision-2`, `gpt-6-luna`) typed questions with `decide`, make or edit pictures by API key with [`image-api`](docs/reference.md#pictures-by-api-key-image-api), make pictures and video clips with [`grok`](docs/reference.md#pictures-and-clips-from-xai-grok), and run multi-turn sessions on the optional standalone daemon.

Runs standalone as a Claude Code / AGY plugin, from scripts via the `sdd` CLI or the loopback `/v1` HTTP API on `127.0.0.1:9080` (typed client: `sdd/client`; job events over SSE at `/v1/events`), or underneath [Omni Floor](https://github.com/ryanthedev/floor) at the software-factory layer.

For [subscription-only Grok 5](docs/reference.md#grok-5-subscription-jobs), run `sdd list-models grok5` with your grok.com browser login. If it reports `Grok 5 not available on this account`, dispatch stops before sending text. The opt-in `grok5` adapter requires an exact model pin and served-model evidence. Use `grok` for metered API-key text, images and video.

## Install

```bash
/plugin marketplace add ryanthedev/rtd-claude-inn
/plugin install sdd@rtd
```

Or run locally (`bun >= 1.3.3`):

```bash
bun install
bun run sdd --help
bun run sdd status
bun run sdd plugin list
```

## Docs
- **Tools, adapters, billing & CLI:** [docs/reference.md](docs/reference.md) · [Adapter plugin bundles](docs/reference.md#adapter-plugin-bundles)
- **HTTP API & `SddHttpClient`:** [docs/reference.md](docs/reference.md#local-http-api-v1-and-sddhttpclient)
- **Usage & budget contract:** [docs/usage-contract.md](docs/usage-contract.md)
- **Orchestration, non-blocking waits (`sdd wait`) & harness gotchas:** [skills/subagent-driven-development/SKILL.md](skills/subagent-driven-development/SKILL.md)
- **Video pipeline:** [skills/video-ingest/SKILL.md](skills/video-ingest/SKILL.md)
- **Multi-agent commander:** [skills/commander/SKILL.md](skills/commander/SKILL.md)
