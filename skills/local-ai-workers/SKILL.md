---
name: local-ai-workers
description: Delegates drafting, research, code analysis, and parallel second opinions to the user's locally installed Claude Code and DeepSeek Harness CLIs via MCP, then audits and revises outputs in stateful multi-turn loops. Use whenever offloading work to local Claude or DeepSeek across any project.
---

# Local AI Workers (Claude Code & DeepSeek Harness)

Use the `local-ai-workers_workers` MCP tools to orchestrate local worker CLIs as Project Manager while keeping credentials strictly inside each CLI's own config.

## Tool Routing Table

| Tool | Best For | Default Mode |
| :--- | :--- | :--- |
| `workers_status` | Verify binary paths, versions, and optional live `OK` ping (`live_probe: true`) | Read-only |
| `ask_claude` | Nuanced drafting, structured analysis, code review, careful editing | `plan` |
| `ask_deepseek` | High-volume drafting, data gathering, fast exploration, alternative takes | `read-only` |
| `ask_both` | Parallel comparison, competing drafts, cross-checking facts or architecture | `read-only` |
| `revise_worker_task` | Stateful multi-turn refinement using a prior `session_id` + critique | Matches original read-only default |
| `list_worker_sessions` | Find recent session IDs to inspect or resume across turns | Read-only |

## PM -> Draft -> Audit -> Revise Loop

1. **Scope**: Define the deliverable, target audience, constraints, and `cwd` (project folder) clearly.
2. **Delegate**: Call `ask_claude`, `ask_deepseek`, or `ask_both`. Capture the returned `session_id`.
3. **Audit**: Check the draft critically for:
   - Missing requirements or unverified claims.
   - Tone, clarity, and adherence to user rules.
   - Concrete edge cases, formatting, or schema errors.
4. **Revise**: If defects exist, call `revise_worker_task` with:
   - `worker`: `"claude"` or `"deepseek"`
   - `session_id`: exact ID returned earlier
   - `audit_feedback`: concrete list of flaws and required fixes
   - `acceptance_criteria`: checkable conditions for sign-off
   Repeat 1–3 rounds until the deliverable passes.
5. **Deliver**: Return the verified final output (and note which worker/rounds produced it when helpful).

## Safety & Permission Modes

- Leave `permission_mode` at its read-only default (`plan` / `read-only`) for drafting, research, reviews, and Q&A.
- Only switch to `acceptEdits` (Claude) or `workspace-write` (DeepSeek) when the user explicitly wants the worker to edit files in `cwd`.
- Never bypass worker configs or connect directly to your local API router (e.g., FreeLLMAPI or Ollama).

## Desktop Skills Integration

- **Claude Code** auto-attaches Claude Desktop's local skills plugin via `--plugin-dir` when present (`include_desktop_skills: true` by default). Pass `include_desktop_skills: false` to opt out for a call, or set `CLAUDE_DESKTOP_SKILLS_DIR` to point at a custom plugin directory.
- **DeepSeek Harness** (`headless`) can load Desktop skills live from `~/.dsh/profiles/desktop/skills` via `skill-filesystem.customSkillDirs` in `~/.dsh/profiles/headless/cordis.patch.yml` (see `examples/dsh-headless-cordis.patch.example.yml`).

## Troubleshooting

- If a worker fails with connection refused or a gateway error, verify that the local router backing Claude Code / DeepSeek Harness (e.g., FreeLLMAPI or Ollama) is running, then re-run `workers_status` with `live_probe: true`.
- If `ask_deepseek` fails on profile config, inspect `~/.dsh/profiles/headless/cordis.patch.yml`.
- Session metadata logs (no secrets, 160-char summaries only) live at `state/sessions.jsonl` inside the installed plugin directory.
