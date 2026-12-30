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

## Batman PM -> Delegate -> Audit -> Improve Loop

1. **Scope**: Define the deliverable, audience, constraints, explicit acceptance criteria, and `cwd` (project folder).
2. **Delegate**: Call `ask_claude`, `ask_deepseek`, or `ask_both` (for parallel competing drafts or independent checks). Save every returned `session_id`.
3. **Audit & Score**: Review every draft critically against four checks before trusting it:
   - Requirements: did it satisfy every instruction without dropping details?
   - Accuracy: are facts, logic, code, and references actually valid?
   - Edge cases: what breaks, misleads, or remains vague?
   - Style & rules: does it match the user's tone, formatting, and hard constraints?
4. **Iterate (Self-Improvement Loop)**: If any defect remains, call `revise_worker_task` with:
   - `worker`: `"claude"` or `"deepseek"`
   - `session_id`: exact ID returned earlier
   - `round`: incrementing integer (`2`, `3`, ...) to track progress
   - `audit_feedback`: concrete list of flaws and required fixes
   - `acceptance_criteria`: tightened, checkable conditions for sign-off
5. **Cross-Worker Adversarial Audit (Optional)**: For high-stakes deliverables, send Worker A's draft to Worker B (read-only) to hunt for blind spots, verify facts, or propose stronger alternatives. Feed the validated critique back to Worker A via `revise_worker_task`.
6. **Stop Condition**: Exit the loop only when zero open defects remain and another iteration yields diminishing returns.
7. **Deliver**: Return the verified final output with a short note on what improved across rounds.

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
