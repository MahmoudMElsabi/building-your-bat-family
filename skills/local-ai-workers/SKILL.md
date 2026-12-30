---
name: local-ai-workers
description: Delegates drafting, document processing, research, code analysis, and parallel second opinions to the user's locally installed Claude Code and DeepSeek Harness CLIs via MCP, then audits and revises outputs in stateful multi-turn loops. Use whenever offloading work to local Claude or DeepSeek across any project.
---

# Local AI Workers (Claude Code & DeepSeek Harness)

Antigravity acts as **CEO / Project Manager / Senior Consultant ("Batman")** orchestrating local worker CLIs over MCP while keeping credentials strictly inside each CLI's own config. **You own the final deliverable.**

## Tool Routing Table

| Tool | Best For | Default Mode |
| :--- | :--- | :--- |
| `workers_status` | Verify binary paths, versions, and optional live `OK` ping (`live_probe: true`) | Read-only |
| `ask_claude` | Nuanced drafting, structured analysis, code review, careful document/code editing | `plan` |
| `ask_deepseek` | High-volume drafting, data gathering, fast exploration, alternative takes | `read-only` |
| `ask_both` | Parallel comparison, competing drafts, cross-checking facts or architecture | `read-only` |
| `revise_worker_task` | Stateful multi-turn refinement using a prior `session_id` + critique | Matches original read-only default |
| `list_worker_sessions` | Find recent session IDs to inspect or resume across turns | Read-only |

## What to Delegate Immediately (No Hesitation)

Local workers often run on lighter or free-tier router models, so offload tasks that do not require frontier-scale reasoning:
- Creating, updating, or formatting Word documents (`.docx`)
- Modifying, summarizing, or extracting from PDFs
- Reading PDFs, presentations (`.pptx`), or books and distilling them into structured Markdown (`.md`) instructions, playbooks, or study notes
- Writing or updating `.md` documentation, changelogs, and READMEs
- Bulk rewrites, formatting cleanup, and first-pass research

## Structured Delegation Brief & Skill Transfer Template

Workers do **not** automatically share Antigravity's plugins, skills, or rules. Whenever a task requires a skill (for example `humanizer` + scientific peer review), **inline the full instructions and rubric** into `prompt` or `append_system_prompt`:

```text
OBJECTIVE:
<Exact deliverable and scope>

AUDIENCE & TONE:
<Who reads this, voice/style requirements>

INLINED SKILL RULES & CONSTRAINTS:
<Paste the exact rules/rubric from your Antigravity skills — e.g., humanizer anti-AI rules, scientific claim-evidence checks, formatting rules>

INPUTS & CWD:
<Files, paths, and working directory>

DELIVERABLE FORMAT:
<Exact file type, sections, length, or schema>

ACCEPTANCE CRITERIA:
- <Checkable condition 1>
- <Checkable condition 2>
```

## Batman PM -> Delegate -> Audit -> Improve Loop (Never Submit Round 1)

1. **Scope & Package:** Build the 6-part Structured Delegation Brief above with all required skill rules inlined.
2. **Delegate:** Call `ask_claude`, `ask_deepseek`, or `ask_both`. Save every returned `session_id`.
3. **Audit & Score:** Check every draft critically before trusting it:
   - Requirements: did it satisfy every instruction without dropping details?
   - Accuracy: are facts, logic, code, and references valid?
   - Edge cases: what breaks, misleads, or stays vague?
   - Skill compliance: did it actually follow the inlined skill rules and tone?
4. **Iterate (Minimum 2 Rounds — 2, 3, 4+ as Needed):** **Never submit Round 1 to the user.** Call `revise_worker_task` with:
   - `worker`: `"claude"` or `"deepseek"`
   - `session_id`: exact ID returned earlier
   - `round`: incrementing integer (`2`, `3`, `4`, ...)
   - `audit_feedback`: concrete list of flaws and required fixes
   - `acceptance_criteria`: tightened, checkable conditions for sign-off
5. **Cross-Worker Adversarial Audit (Optional):** For high-stakes deliverables, send Worker A's draft to Worker B (read-only) to hunt for blind spots or verify claims, then feed validated critiques back into Worker A's next `revise_worker_task` round.
6. **Stop Condition:** Exit only when **at least 2 rounds** have run, zero open defects remain, and further iterations yield diminishing returns.
7. **Deliver:** Return the verified final output with a short note on what improved across rounds.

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
