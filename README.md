# Building Your Bat Family

Inspired by Batman's crew, this plugin puts **Google Antigravity** in the Batman seat (Project Manager, Strategist, and Auditor) coordinating your local **Bat Family** of headless sub-agent workers: **Claude Code CLI** and **DeepSeek Harness CLI (`dsh --profile headless`)** over stdio MCP.

Both worker CLIs run as headless subprocesses on your machine **however they are built or configured** — FreeLLMAPI, Ollama, custom local proxies, OAuth login, or direct provider keys — without handing credentials to Antigravity.

## Architecture

```text
Antigravity ("Batman" — Project Manager / Auditor)
  │
  │ stdio JSON-RPC (MCP)
  ▼
local-ai-workers/server/index.mjs  (zero external dependencies, Node.js ESM)
  ├──► Claude Code CLI      (claude -p --output-format json --permission-mode plan)
  │      └── reads ~/.claude/settings.json ──► FreeLLMAPI / Ollama / Direct API
  └──► DeepSeek Harness CLI (dsh --profile headless --json --permission-mode read-only)
         └── reads ~/.dsh/profiles/headless/ ──► FreeLLMAPI / Ollama / Direct API
```

## Why This Design

- **Credential isolation:** Antigravity never reads, stores, or passes `FREELLMAPI_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or provider keys, and never sends HTTP requests to `127.0.0.1:31415` or Ollama directly. Each CLI owns its own auth and routing config.
- **Zero dependencies:** Pure Node.js standard library (`node:child_process`, `node:fs`, `node:os`, `node:path`). Nothing to `npm install`.
- **Read-only by default:** Claude defaults to `plan` and DeepSeek defaults to `read-only`. Write access (`acceptEdits` / `workspace-write`) only happens when explicitly requested for a scoped `cwd`.
- **Stateful audit-revise loop:** Every worker run returns a `session_id` so Antigravity can send targeted feedback through `revise_worker_task` until the deliverable passes review.
- **Parallel second opinions:** `ask_both` dispatches tasks to Claude Code and DeepSeek Harness concurrently to compare drafts, architectures, or factual claims.

## Prerequisites

- **Node.js** 18 or newer
- **Google Antigravity** (desktop app)
- At least one local worker CLI installed and working on your machine:
  - **Claude Code CLI** (on `PATH`, installed with Claude Desktop, or pointed to via `CLAUDE_CLI_PATH`)
  - **DeepSeek Harness CLI** (Desktop install, on `PATH`, or pointed to via `DSH_EXE_PATH` + `DSH_CLI_JS_PATH`)
- Optional: A running local router such as **FreeLLMAPI** or **Ollama** bridge configured inside each CLI

## Quick Start

### 1. Clone the repository

```bash
git clone https://github.com/MahmoudMElsabi/building-your-bat-family.git
cd building-your-bat-family
```

### 2. Install into Antigravity's global plugins directory

**Windows (PowerShell):**
```powershell
.\scripts\install.ps1
```

**macOS / Linux:**
```bash
chmod +x ./scripts/install.sh
./scripts/install.sh
```

**Manual install:** Clone or copy this repository directly into `~/.gemini/config/plugins/local-ai-workers`. Both install scripts preserve any existing `state/` session log folder on upgrades.

Restart Antigravity if the plugin does not load immediately.

## Connecting Local Backends (FreeLLMAPI / Ollama)

Configure each CLI independently so Antigravity never touches your API keys.

### Claude Code (`~/.claude/settings.json`)

Point Claude Code at your local Anthropic-compatible gateway (for example FreeLLMAPI or an Ollama bridge). See [`examples/claude-settings.example.json`](examples/claude-settings.example.json):

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:31415",
    "ANTHROPIC_AUTH_TOKEN": "YOUR_LOCAL_ROUTER_API_KEY",
    "ANTHROPIC_MODEL": "auto",
    "ANTHROPIC_SMALL_FAST_MODEL": "auto"
  }
}
```

### DeepSeek Harness (`~/.dsh/profiles/headless/cordis.patch.yml`)

Configure the headless profile and keep secrets inside `~/.dsh/.env`. See [`examples/dsh-headless-cordis.patch.example.yml`](examples/dsh-headless-cordis.patch.example.yml):

```yaml
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: freellmapi
    model: auto

# Optional: share Desktop skills with the headless profile without duplicating files
- id: skill-filesystem
  name: "@deepseek-ai/dsh-skill-filesystem"
  config:
    customSkillDirs:
      - "~/.dsh/profiles/desktop/skills"
```

## MCP Tools Reference

Once loaded, the server registers under `local-ai-workers_workers` with six tools:

| Tool | Purpose | Default Mode |
| :--- | :--- | :--- |
| `workers_status` | Reports detected CLI paths, versions, Desktop skills, and optional live ping (`live_probe: true`) | Read-only |
| `ask_claude` | Sends a task via stdin to Claude Code CLI and returns `result` + `session_id` | `plan` |
| `ask_deepseek` | Sends a task via stdin to `dsh --profile headless` and returns `result` + `session_id` | `read-only` |
| `ask_both` | Runs Claude Code and DeepSeek Harness in parallel for competing drafts or cross-checks | `read-only` |
| `revise_worker_task` | Resumes a prior `session_id` with structured `audit_feedback` and `acceptance_criteria` | Read-only |
| `list_worker_sessions` | Reads recent session metadata (no prompts or secrets, 160-char summary only) from `state/sessions.jsonl` | Read-only |

The bundled [`rules/AGENTS.md`](rules/AGENTS.md) and [`skills/local-ai-workers/SKILL.md`](skills/local-ai-workers/SKILL.md) configure Antigravity to operate as **CEO / Project Manager / Senior Consultant ("Batman")** — owning the final outcome, offloading routine work to lighter local workers, transferring skill instructions explicitly, and running multi-round audit loops before anything reaches you.

## The Self-Improvement Loop (How Batman Leads)

1. **Model-Aware Delegation:** Antigravity immediately offloads routine or document-heavy tasks that do not need frontier-scale tokens — Word (`.docx`) edits, PDF modifications, reading PDFs/slides/books into structured `.md` instructions, and documentation — to local workers.
2. **Full Skill & Instruction Transfer:** Because workers do not share Antigravity's plugins or skills, Antigravity packages a structured brief (`Objective`, `Audience & Tone`, `Inlined Skill Rules & Constraints`, `Inputs & cwd`, `Deliverable Format`, `Acceptance Criteria`) into every delegation.
3. **Never Submit Round 1:** Antigravity never passes a worker's first draft straight to the user. It audits every output critically for missing requirements, factual errors, edge cases, and skill compliance.
4. **Multi-Iteration Improvement (2–4+ Rounds):** Calls `revise_worker_task` with an incrementing `round` number, specific `audit_feedback`, and tightened `acceptance_criteria`, optionally running a cross-worker audit (`ask_both` / Worker B critiquing Worker A).
5. **Deliver:** Stops only after at least two rounds, zero open defects remain, and extra iterations yield diminishing returns.

## Environment Variable Overrides

All auto-discovery defaults can be overridden via environment variables:

| Variable | Purpose |
| :--- | :--- |
| `CLAUDE_CLI_PATH` | Explicit path to `claude` / `claude.exe` |
| `CLAUDE_DESKTOP_SKILLS_DIR` | Explicit path to a Claude Desktop skills plugin folder (contains `.claude-plugin/plugin.json` and `skills/`) |
| `DSH_EXE_PATH` | Explicit path to `DeepSeek Harness.exe` (paired with `DSH_CLI_JS_PATH`) |
| `DSH_CLI_JS_PATH` | Explicit path to DeepSeek Harness `cli.js` |
| `DSH_MODEL_PROVIDER` | Provider name used when overriding DeepSeek models at runtime via `--patch` (default: `freellmapi`) |
| `DSH_PROFILE` | DeepSeek Harness profile passed to `--profile` (default: `headless`) |
| `DSH_ALLOW_DANGEROUS_ACCESS` | Set to `1` to explicitly enable DeepSeek `danger-full-access` mode (disabled by default) |

## Verification

Run the offline MCP protocol check (no live LLM calls required):

```bash
npm test
```

Run the full live end-to-end check against your installed workers (tests `ask_claude`, `ask_deepseek`, `revise_worker_task`, and `ask_both`):

```bash
npm run test:live
```

## Troubleshooting

- **Connection refused / gateway error:** Confirm your local router (FreeLLMAPI, Ollama bridge, etc.) is running and reachable by the CLI directly, then run `workers_status` with `live_probe: true`.
- **Worker binary not found:** Set `CLAUDE_CLI_PATH` or `DSH_EXE_PATH` + `DSH_CLI_JS_PATH` explicitly, or add the binary folder to `PATH`.
- **DeepSeek Harness profile error:** Check `~/.dsh/profiles/headless/cordis.patch.yml` and ensure your provider matches `DSH_MODEL_PROVIDER` (default: `freellmapi`).
- **Session logs:** Stored locally inside `<plugin-dir>/state/sessions.jsonl` and excluded from git via `.gitignore`.

## License

MIT — see [`LICENSE`](LICENSE).
