#!/usr/bin/env node
/**
 * Global Antigravity MCP stdio server bridging to locally installed
 * Claude Code CLI and DeepSeek Harness CLI (`dsh --profile headless`).
 *
 * Security invariants:
 * - Zero direct HTTP calls to FreeLLMAPI or any external API.
 * - Never reads, copies, logs, or stores worker API keys or auth tokens.
 * - Diagnostics go strictly to stderr; stdout carries only JSON-RPC lines.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_DIR = path.resolve(__dirname, "..");
const STATE_DIR = path.join(PLUGIN_DIR, "state");
const SESSIONS_LOG = path.join(STATE_DIR, "sessions.jsonl");

const SERVER_NAME = "local-ai-workers";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_SECONDS = 300;
const MIN_TIMEOUT_SECONDS = 10;
const MAX_TIMEOUT_SECONDS = 1800;
const MAX_STDERR_CHARS = 4000;

const CLAUDE_ALLOWED_MODES = new Set(["plan", "acceptEdits", "dontAsk", "default"]);
const ALLOW_DANGEROUS_DSH = process.env.DSH_ALLOW_DANGEROUS_ACCESS === "1";
const DSH_ALLOWED_MODES = new Set(
  ALLOW_DANGEROUS_DSH
    ? ["read-only", "workspace-write", "danger-full-access"]
    : ["read-only", "workspace-write"]
);
const DSH_ALLOWED_APPROVALS = new Set(["ask", "never"]);
const CLAUDE_ALLOWED_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const MODEL_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]+$/;
const CMD_UNSAFE_PATTERN = /[\0\r\n&|<>^%!"'`]/;

function logErr(msg) {
  process.stderr.write(`[local-ai-workers] ${msg}\n`);
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  sendJson({ jsonrpc: "2.0", id, error });
}

function tailText(text, maxChars = MAX_STDERR_CHARS) {
  if (!text) return "";
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(trimmed.length - maxChars);
}

function summarizeTask(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

function clampTimeoutMs(timeoutSeconds) {
  const secs =
    typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds)
      ? Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, timeoutSeconds))
      : DEFAULT_TIMEOUT_SECONDS;
  return Math.round(secs * 1000);
}

function isFile(filePath) {
  try {
    return Boolean(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDir(dirPath) {
  try {
    return Boolean(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseSemver(ver) {
  const match = String(ver).match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemverDesc(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pb[i] - pa[i];
  }
  return b.localeCompare(a);
}

function resolveEffectiveCwd(requestedCwd) {
  if (requestedCwd !== undefined && requestedCwd !== null && requestedCwd !== "") {
    if (typeof requestedCwd !== "string") {
      throw new Error("cwd must be a string path.");
    }
    const resolved = path.resolve(requestedCwd);
    if (!isDir(resolved)) {
      throw new Error(`cwd does not exist or is not a directory: ${resolved}`);
    }
    return resolved;
  }
  const procCwd = process.cwd();
  if (isDir(procCwd)) return procCwd;
  return os.homedir();
}

function validateStringArray(val, fieldName) {
  if (val === undefined || val === null) return [];
  if (!Array.isArray(val) || val.some((x) => typeof x !== "string" || !x.trim())) {
    throw new Error(`${fieldName} must be an array of non-empty strings.`);
  }
  return val.map((x) => x.trim());
}

function validateDirArray(val, fieldName) {
  const rawDirs = validateStringArray(val, fieldName);
  return rawDirs.map((dir) => {
    if (/[\0\r\n]/.test(dir)) {
      throw new Error(`${fieldName} entries must not contain control characters.`);
    }
    const resolved = path.resolve(dir);
    if (!isDir(resolved)) {
      throw new Error(`${fieldName} directory does not exist or is not a directory: ${resolved}`);
    }
    return resolved;
  });
}

function resolveWindowsCmdShim(cmdPath) {
  if (process.platform !== "win32" || !cmdPath || !cmdPath.toLowerCase().endsWith(".cmd")) {
    return null;
  }
  try {
    const fd = fs.openSync(cmdPath, "r");
    let content = "";
    try {
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      content = buf.toString("utf8", 0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
    const match = content.match(/%(?:~)?dp0%[\\/]([^\s"']+\.(?:m|c)?js)/i);
    if (!match) return null;
    const scriptPath = path.resolve(path.dirname(cmdPath), match[1]);
    if (isFile(scriptPath)) {
      return { mode: "node-script", command: process.execPath, scriptPath };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Dynamically locates the Claude Code CLI executable.
 * Priority: CLAUDE_CLI_PATH -> non-WindowsApps PATH entry -> newest semver under Claude Desktop dirs.
 */
function resolveClaudeBinary() {
  if (process.env.CLAUDE_CLI_PATH && isFile(process.env.CLAUDE_CLI_PATH)) {
    const shim = resolveWindowsCmdShim(process.env.CLAUDE_CLI_PATH);
    if (shim) return { ...shim, source: "env:CLAUDE_CLI_PATH" };
    return { command: process.env.CLAUDE_CLI_PATH, source: "env:CLAUDE_CLI_PATH" };
  }

  const pathEnv = process.env.PATH || "";
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
  const candidates = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  for (const dir of pathDirs) {
    if (/\\WindowsApps(\\|$)/i.test(dir)) continue;
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) {
        const shim = resolveWindowsCmdShim(candidate);
        if (shim) return { ...shim, source: "PATH" };
        return { command: candidate, source: "PATH" };
      }
    }
  }

  if (process.platform !== "win32") {
    const unixCandidates = [
      path.join(os.homedir(), ".local", "bin", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ];
    for (const candidate of unixCandidates) {
      if (isFile(candidate)) {
        return { command: candidate, source: "unix-fallback" };
      }
    }
    return null;
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const roots = [
    path.join(localAppData, "Claude-3p", "claude-code"),
    path.join(localAppData, "Claude-Data", "claude_pzs8sxrjxfjjc", "claude-code"),
  ];

  const found = [];
  for (const root of roots) {
    if (!isDir(root)) continue;
    let versions = [];
    try {
      versions = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue;
    }
    for (const ver of versions) {
      const verDir = path.join(root, ver);
      const direct = path.join(verDir, "claude.exe");
      if (isFile(direct)) {
        found.push({ version: ver, command: direct, source: root });
      }
      let subEntries = [];
      try {
        subEntries = fs.readdirSync(verDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        continue;
      }
      for (const sub of subEntries) {
        const nested = path.join(verDir, sub, "claude.exe");
        if (isFile(nested)) {
          found.push({ version: ver, command: nested, source: root });
        }
      }
    }
  }

  if (found.length > 0) {
    found.sort((a, b) => compareSemverDesc(a.version, b.version));
    return { command: found[0].command, source: "claude-desktop-auto", detectedVersion: found[0].version };
  }

  return null;
}

function listSkillNames(skillsDir) {
  if (!isDir(skillsDir)) return [];
  try {
    return fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * Discovers Claude Desktop's local skills plugin directories containing
 * both `.claude-plugin/plugin.json` and `skills/`.
 */
function resolveClaudeDesktopSkillPlugins() {
  const isValidPluginDir = (dir) =>
    isFile(path.join(dir, ".claude-plugin", "plugin.json")) && isDir(path.join(dir, "skills"));

  const envDir = process.env.CLAUDE_DESKTOP_SKILLS_DIR;
  if (envDir) {
    const resolved = path.resolve(envDir);
    if (isValidPluginDir(resolved)) {
      return [{ dir: resolved, skills: listSkillNames(path.join(resolved, "skills")) }];
    }
    return [];
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const root = path.join(localAppData, "Claude-3p", "local-agent-mode-sessions", "skills-plugin");
  if (!isDir(root)) return [];

  const found = [];
  const seen = new Set();
  const scan = (dir, depth) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    if (isValidPluginDir(dir)) {
      found.push({ dir, skills: listSkillNames(path.join(dir, "skills")) });
      return;
    }
    if (depth >= 2) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      scan(path.join(dir, entry.name), depth + 1);
    }
  };

  scan(root, 0);
  return found;
}

/**
 * Inspects DeepSeek Harness Desktop skills and checks whether the headless profile links them.
 */
function resolveDeepSeekDesktopSkills() {
  const dshDir = path.join(os.homedir(), ".dsh");
  const skillsDir = path.join(dshDir, "profiles", "desktop", "skills");
  const headlessPatch = path.join(dshDir, "profiles", "headless", "cordis.patch.yml");
  const names = listSkillNames(skillsDir);
  let linkedInHeadless = false;
  try {
    const content = fs.readFileSync(headlessPatch, "utf8");
    linkedInHeadless = /desktop[\\/]+skills/i.test(content);
  } catch {
    linkedInHeadless = false;
  }
  return {
    dir: isDir(skillsDir) ? skillsDir : null,
    linked_in_headless: linkedInHeadless,
    count: names.length,
    names,
  };
}

/**
 * Dynamically locates DeepSeek Harness CLI (`DeepSeek Harness.exe` + `cli.js` run as Node,
 * falling back to `dsh.cmd` / `dsh`).
 */
function resolveDeepSeekHarness() {
  const envExe = process.env.DSH_EXE_PATH;
  const envCli = process.env.DSH_CLI_JS_PATH;
  if (envExe && envCli && isFile(envExe) && isFile(envCli)) {
    return {
      mode: "electron-node",
      command: envExe,
      cliJs: envCli,
      source: "env:DSH_EXE_PATH+DSH_CLI_JS_PATH",
    };
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const installRoot = path.join(localAppData, "Programs", "DeepSeek Harness");
  const defaultExe = path.join(installRoot, "DeepSeek Harness.exe");
  const defaultCli = path.join(
    installRoot,
    "resources",
    "app.asar",
    "dsh",
    "node_modules",
    "@deepseek-ai",
    "dsh-desktop-host",
    "lib",
    "cli.js"
  );

  // Note: files inside app.asar are readable by Electron's patched fs, not always standard fs.statSync.
  if (isFile(defaultExe)) {
    const asarPath = path.join(installRoot, "resources", "app.asar");
    if (isFile(asarPath) || isFile(defaultCli)) {
      return {
        mode: "electron-node",
        command: defaultExe,
        cliJs: defaultCli,
        source: "dsh-desktop-electron-node",
      };
    }
  }

  const defaultCmd = path.join(installRoot, "resources", "runtime", "cli", "bin", "dsh.cmd");
  if (isFile(defaultCmd)) {
    const shim = resolveWindowsCmdShim(defaultCmd);
    if (shim) return { ...shim, source: "dsh-runtime-cmd" };
    return { mode: "cmd", command: defaultCmd, source: "dsh-runtime-cmd" };
  }

  const pathEnv = process.env.PATH || "";
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
  const candidates = process.platform === "win32" ? ["dsh.cmd", "dsh.exe", "dsh"] : ["dsh"];
  for (const dir of pathDirs) {
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) {
        const shim = resolveWindowsCmdShim(candidate);
        if (shim) return { ...shim, source: "PATH" };
        return { mode: name.endsWith(".cmd") ? "cmd" : "bin", command: candidate, source: "PATH" };
      }
    }
  }

  return null;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {}
      });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  } else {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

function runProcess({ command, args, cwd, env, stdinText, timeoutMs, useShell = false }) {
  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, durationMs: Date.now() - start });
    };

    if (useShell) {
      if (
        CMD_UNSAFE_PATTERN.test(String(command || "")) ||
        args.some((a) => CMD_UNSAFE_PATTERN.test(String(a ?? "")))
      ) {
        finish({
          exitCode: -1,
          stdout: "",
          stderr: "",
          timedOut: false,
          spawnError:
            "Refused to invoke Windows .cmd wrapper with shell metacharacters. Set CLAUDE_CLI_PATH or DSH_EXE_PATH/DSH_CLI_JS_PATH to a native binary or Node script.",
        });
        return;
      }
    }

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: env || process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: useShell,
      });
    } catch (err) {
      finish({
        exitCode: -1,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      finish({
        exitCode: -1,
        stdout,
        stderr,
        timedOut,
        spawnError: err instanceof Error ? err.message : String(err),
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      finish({
        exitCode: code ?? -1,
        stdout,
        stderr,
        timedOut,
        spawnError: null,
      });
    });

    child.stdin.on("error", () => {
      // Child may exit before consuming stdin.
    });
    if (typeof stdinText === "string" && stdinText.length > 0) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}

async function appendSessionRecord(record) {
  try {
    await fsp.mkdir(STATE_DIR, { recursive: true });
    await fsp.appendFile(SESSIONS_LOG, `${JSON.stringify(record)}\n`, "utf8");
  } catch (err) {
    logErr(`Failed to log session record: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function readSessionRecords({ worker, limit = 20 } = {}) {
  try {
    const raw = await fsp.readFile(SESSIONS_LOG, "utf8");
    const items = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (worker && parsed.worker !== worker) continue;
        items.push(parsed);
      } catch {}
    }
    const maxItems =
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.min(200, Math.max(1, Math.floor(limit)))
        : 20;
    return { ok: true, count: items.length, sessions: items.slice(-maxItems).reverse(), log_path: SESSIONS_LOG };
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: true, count: 0, sessions: [], log_path: SESSIONS_LOG };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err), sessions: [] };
  }
}

function parseClaudeOutput(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object" && (obj.type === "result" || typeof obj.result === "string")) {
        return { parsed: obj, isJson: true };
      }
    } catch {}
  }
  return { parsed: null, isJson: false };
}

function parseDeepSeekNdjson(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).filter((l) => l.trim().length > 0);
  let sessionId = null;
  let finalEvent = null;
  let errorMessage = null;
  const textChunks = [];
  let sawJson = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
      sawJson = true;
    } catch {
      continue;
    }
    if (typeof obj.sessionId === "string" && obj.sessionId) {
      sessionId = obj.sessionId;
    } else if (typeof obj.session_id === "string" && obj.session_id) {
      sessionId = obj.session_id;
    }
    if (obj.type === "final") {
      finalEvent = obj;
    } else if (obj.type === "text" && typeof obj.text === "string") {
      textChunks.push(obj.text);
    } else if (obj.type === "error") {
      errorMessage = typeof obj.message === "string" ? obj.message : JSON.stringify(obj);
    }
  }

  const finalReason = finalEvent?.reason?.kind ?? null;
  const resultText =
    finalEvent && typeof finalEvent.text === "string"
      ? finalEvent.text
      : textChunks.join("");

  return {
    sawJson,
    sessionId,
    finalReason,
    resultText,
    errorMessage,
  };
}

async function runClaude(params) {
  const prompt = params.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) {
    return { ok: false, worker: "claude", error: "prompt must be a non-empty string." };
  }

  const permissionMode = params.permission_mode ?? "plan";
  if (!CLAUDE_ALLOWED_MODES.has(permissionMode)) {
    return {
      ok: false,
      worker: "claude",
      error: `Invalid permission_mode "${permissionMode}". Allowed: ${Array.from(CLAUDE_ALLOWED_MODES).join(", ")}.`,
    };
  }

  if (params.session_id) {
    if (typeof params.session_id !== "string" || !SESSION_ID_PATTERN.test(params.session_id)) {
      return { ok: false, worker: "claude", error: "Invalid session_id format." };
    }
  }

  if (params.model) {
    if (typeof params.model !== "string" || !MODEL_PATTERN.test(params.model)) {
      return { ok: false, worker: "claude", error: "Invalid model identifier." };
    }
  }

  if (params.effort) {
    if (!CLAUDE_ALLOWED_EFFORTS.has(params.effort)) {
      return {
        ok: false,
        worker: "claude",
        error: `Invalid effort "${params.effort}". Allowed: ${Array.from(CLAUDE_ALLOWED_EFFORTS).join(", ")}.`,
      };
    }
  }

  if (params.append_system_prompt) {
    if (typeof params.append_system_prompt !== "string") {
      return { ok: false, worker: "claude", error: "append_system_prompt must be a string." };
    }
  }

  let addDirs;
  try {
    addDirs = validateDirArray(params.add_dirs, "add_dirs");
  } catch (err) {
    return { ok: false, worker: "claude", error: err.message };
  }

  let cwd;
  try {
    cwd = resolveEffectiveCwd(params.cwd);
  } catch (err) {
    return { ok: false, worker: "claude", error: err.message };
  }

  const resolved = resolveClaudeBinary();
  if (!resolved) {
    return {
      ok: false,
      worker: "claude",
      error: "Claude Code CLI binary not found. Set CLAUDE_CLI_PATH or install Claude Code.",
    };
  }

  const args = resolved.mode === "node-script" ? [resolved.scriptPath] : [];
  args.push("-p", "--output-format", "json", "--permission-prompts", "none");
  if (permissionMode !== "default") {
    args.push("--permission-mode", permissionMode);
  }
  if (params.session_id) {
    args.push("--resume", params.session_id);
  }
  if (params.model) {
    args.push("--model", params.model);
  }
  if (params.effort) {
    args.push("--effort", params.effort);
  }
  if (params.append_system_prompt) {
    args.push("--append-system-prompt", params.append_system_prompt);
  }
  for (const dir of addDirs) {
    args.push("--add-dir", dir);
  }

  if (params.persist_session === false) {
    args.push("--no-session-persistence");
  }

  const desktopPlugins =
    params.include_desktop_skills === false ? [] : resolveClaudeDesktopSkillPlugins();
  for (const plugin of desktopPlugins) {
    args.push("--plugin-dir", plugin.dir);
  }

  const timeoutMs = clampTimeoutMs(params.timeout_seconds);
  const proc = await runProcess({
    command: resolved.command,
    args,
    cwd,
    env: process.env,
    stdinText: prompt,
    timeoutMs,
    useShell:
      process.platform === "win32" &&
      resolved.mode !== "node-script" &&
      resolved.command.toLowerCase().endsWith(".cmd"),
  });

  const { parsed, isJson } = parseClaudeOutput(proc.stdout);
  const stderrExcerpt = tailText(proc.stderr);
  const sessionId = parsed?.session_id ?? params.session_id ?? null;
  const resultText = isJson ? (parsed.result ?? "") : String(proc.stdout || "").trim();
  const isError = Boolean(proc.spawnError || proc.timedOut || proc.exitCode !== 0 || parsed?.is_error);

  const response = {
    ok: !isError,
    worker: "claude",
    session_id: sessionId,
    result: resultText,
    model: params.model || (parsed?.modelUsage ? Object.keys(parsed.modelUsage)[0] : "default"),
    permission_mode: permissionMode,
    desktop_skills_loaded: desktopPlugins.length > 0,
    duration_ms: parsed?.duration_ms ?? proc.durationMs,
    num_turns: parsed?.num_turns ?? null,
    permission_denials: Array.isArray(parsed?.permission_denials) ? parsed.permission_denials : [],
    exit_code: proc.exitCode,
    timed_out: proc.timedOut,
    stderr_excerpt: stderrExcerpt,
    cwd,
  };
  if (proc.spawnError) response.error = proc.spawnError;
  else if (proc.timedOut) response.error = `Timed out after ${Math.round(timeoutMs / 1000)}s.`;
  else if (isError) response.error = resultText || stderrExcerpt || `Claude exited with code ${proc.exitCode}.`;

  if (params.persist_session !== false && !params.skip_log) {
    await appendSessionRecord({
      timestamp: new Date().toISOString(),
      worker: "claude",
      session_id: sessionId,
      cwd,
      model: response.model,
      permission_mode: permissionMode,
      ok: response.ok,
      duration_ms: response.duration_ms,
      ...(typeof params.round === "number" ? { round: params.round } : {}),
      task_summary: summarizeTask(prompt),
    });
  }

  return response;
}

async function runDeepSeek(params) {
  const prompt = params.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) {
    return { ok: false, worker: "deepseek", error: "prompt must be a non-empty string." };
  }

  const permissionMode = params.permission_mode ?? "read-only";
  if (!DSH_ALLOWED_MODES.has(permissionMode)) {
    return {
      ok: false,
      worker: "deepseek",
      error: `Invalid permission_mode "${permissionMode}". Allowed: ${Array.from(DSH_ALLOWED_MODES).join(", ")}.`,
    };
  }

  const approvalPolicy = params.approval_policy ?? "never";
  if (!DSH_ALLOWED_APPROVALS.has(approvalPolicy)) {
    return {
      ok: false,
      worker: "deepseek",
      error: `Invalid approval_policy "${approvalPolicy}". Allowed: ${Array.from(DSH_ALLOWED_APPROVALS).join(", ")}.`,
    };
  }

  const dshProfile = process.env.DSH_PROFILE || "headless";
  if (!SAFE_IDENTIFIER_PATTERN.test(dshProfile)) {
    return { ok: false, worker: "deepseek", error: "Invalid DSH_PROFILE identifier." };
  }

  const dshProvider = process.env.DSH_MODEL_PROVIDER || "freellmapi";
  if (!SAFE_IDENTIFIER_PATTERN.test(dshProvider)) {
    return { ok: false, worker: "deepseek", error: "Invalid DSH_MODEL_PROVIDER identifier." };
  }

  if (params.session_id) {
    if (typeof params.session_id !== "string" || !SESSION_ID_PATTERN.test(params.session_id)) {
      return { ok: false, worker: "deepseek", error: "Invalid session_id format." };
    }
  }

  if (params.model) {
    if (typeof params.model !== "string" || !MODEL_PATTERN.test(params.model)) {
      return { ok: false, worker: "deepseek", error: "Invalid model identifier." };
    }
  }

  let addDirs;
  try {
    addDirs = validateDirArray(params.add_dirs, "add_dirs");
  } catch (err) {
    return { ok: false, worker: "deepseek", error: err.message };
  }

  let cwd;
  try {
    cwd = resolveEffectiveCwd(params.cwd);
  } catch (err) {
    return { ok: false, worker: "deepseek", error: err.message };
  }

  const resolved = resolveDeepSeekHarness();
  if (!resolved) {
    return {
      ok: false,
      worker: "deepseek",
      error: "DeepSeek Harness CLI not found. Set DSH_EXE_PATH/DSH_CLI_JS_PATH or install DeepSeek Harness.",
    };
  }

  const baseArgs =
    resolved.mode === "electron-node"
      ? ["--expose-internals", resolved.cliJs]
      : resolved.mode === "node-script"
        ? [resolved.scriptPath]
        : [];

  baseArgs.push(
    "--profile",
    dshProfile,
    "--json",
    "--permission-mode",
    permissionMode,
    "--approval-policy",
    approvalPolicy
  );

  if (params.session_id) {
    baseArgs.push("--session-id", params.session_id);
  }

  for (const dir of addDirs) {
    baseArgs.push("--add-dir", dir);
  }

  let tempPatchPath = null;
  try {
    if (params.model) {
      const tmpName = `dsh-model-${Date.now()}-${Math.random().toString(16).slice(2)}.patch.yml`;
      tempPatchPath = path.join(os.tmpdir(), tmpName);
      const patchYaml = [
        "- id: agent-default-model",
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        "  config:",
        `    provider: ${JSON.stringify(dshProvider)}`,
        `    model: ${JSON.stringify(params.model)}`,
        "",
      ].join("\n");
      await fsp.writeFile(tempPatchPath, patchYaml, "utf8");
      baseArgs.push("--patch", tempPatchPath);
    }

    // `-` reads the task prompt from stdin, avoiding Windows CLI length/quoting issues.
    baseArgs.push("-");

    const env =
      resolved.mode === "electron-node"
        ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
        : process.env;

    const timeoutMs = clampTimeoutMs(params.timeout_seconds);
    const proc = await runProcess({
      command: resolved.command,
      args: baseArgs,
      cwd,
      env,
      stdinText: prompt,
      timeoutMs,
      useShell: process.platform === "win32" && resolved.mode === "cmd",
    });

    const parsed = parseDeepSeekNdjson(proc.stdout);
    const stderrExcerpt = tailText(proc.stderr);
    const resultText = parsed.sawJson ? parsed.resultText : String(proc.stdout || "").trim();
    const isError = Boolean(
      proc.spawnError ||
        proc.timedOut ||
        proc.exitCode !== 0 ||
        parsed.errorMessage ||
        (parsed.finalReason && parsed.finalReason !== "completed")
    );

    const response = {
      ok: !isError,
      worker: "deepseek",
      session_id: parsed.sessionId ?? params.session_id ?? null,
      result: resultText,
      model: params.model || `default (profile: ${dshProfile})`,
      permission_mode: permissionMode,
      approval_policy: approvalPolicy,
      duration_ms: proc.durationMs,
      exit_code: proc.exitCode,
      timed_out: proc.timedOut,
      stderr_excerpt: stderrExcerpt,
      cwd,
    };
    if (proc.spawnError) response.error = proc.spawnError;
    else if (proc.timedOut) response.error = `Timed out after ${Math.round(timeoutMs / 1000)}s.`;
    else if (parsed.errorMessage) response.error = parsed.errorMessage;
    else if (isError) {
      response.error =
        (parsed.finalReason && `Run ended with reason: ${parsed.finalReason}`) ||
        stderrExcerpt ||
        resultText ||
        `DeepSeek Harness exited with code ${proc.exitCode}.`;
    }

    if (!params.skip_log) {
      await appendSessionRecord({
        timestamp: new Date().toISOString(),
        worker: "deepseek",
        session_id: response.session_id,
        cwd,
        model: response.model,
        permission_mode: permissionMode,
        ok: response.ok,
        duration_ms: response.duration_ms,
        ...(typeof params.round === "number" ? { round: params.round } : {}),
        task_summary: summarizeTask(prompt),
      });
    }

    return response;
  } finally {
    if (tempPatchPath) {
      await fsp.rm(tempPatchPath, { force: true }).catch(() => {});
    }
  }
}

async function getWorkerVersion(worker, resolved) {
  if (!resolved) return null;
  if (worker === "claude") {
    const args = resolved.mode === "node-script" ? [resolved.scriptPath, "--version"] : ["--version"];
    const res = await runProcess({
      command: resolved.command,
      args,
      cwd: os.homedir(),
      env: process.env,
      stdinText: "",
      timeoutMs: 10000,
      useShell:
        process.platform === "win32" &&
        resolved.mode !== "node-script" &&
        resolved.command.toLowerCase().endsWith(".cmd"),
    });
    return res.exitCode === 0 ? res.stdout.trim().split(/\r?\n/)[0] : resolved.detectedVersion ?? null;
  }
  const args =
    resolved.mode === "electron-node"
      ? ["--expose-internals", resolved.cliJs, "--version"]
      : resolved.mode === "node-script"
        ? [resolved.scriptPath, "--version"]
        : ["--version"];
  const env = resolved.mode === "electron-node" ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env;
  const res = await runProcess({
    command: resolved.command,
    args,
    cwd: os.homedir(),
    env,
    stdinText: "",
    timeoutMs: 15000,
    useShell: process.platform === "win32" && resolved.mode === "cmd",
  });
  return res.exitCode === 0 ? res.stdout.trim().split(/\r?\n/)[0] : null;
}

async function handleWorkersStatus(args = {}) {
  const claudeResolved = resolveClaudeBinary();
  const dshResolved = resolveDeepSeekHarness();

  const [claudeVersion, dshVersion] = await Promise.all([
    getWorkerVersion("claude", claudeResolved),
    getWorkerVersion("deepseek", dshResolved),
  ]);

  const claudePlugins = resolveClaudeDesktopSkillPlugins();
  const claudeSkillNames = Array.from(new Set(claudePlugins.flatMap((p) => p.skills))).sort((a, b) =>
    a.localeCompare(b)
  );
  const dshDesktopSkills = resolveDeepSeekDesktopSkills();

  const status = {
    ok: Boolean(claudeResolved || dshResolved),
    claude: {
      available: Boolean(claudeResolved),
      command: claudeResolved?.command ?? null,
      source: claudeResolved?.source ?? null,
      version: claudeVersion,
      desktop_skills: {
        plugin_dirs: claudePlugins.map((p) => p.dir),
        count: claudeSkillNames.length,
        names: claudeSkillNames,
      },
    },
    deepseek: {
      available: Boolean(dshResolved),
      mode: dshResolved?.mode ?? null,
      command: dshResolved?.command ?? null,
      cli_js: dshResolved?.cliJs ?? null,
      source: dshResolved?.source ?? null,
      version: dshVersion,
      desktop_skills: dshDesktopSkills,
    },
    sessions_log: SESSIONS_LOG,
  };

  if (args.live_probe) {
    const [claudeProbe, dshProbe] = await Promise.all([
      claudeResolved
        ? runClaude({
            prompt: "Reply with exactly: OK",
            permission_mode: "plan",
            persist_session: false,
            skip_log: true,
            timeout_seconds: 60,
          })
        : Promise.resolve({ ok: false, error: "Not installed" }),
      dshResolved
        ? runDeepSeek({
            prompt: "Reply with exactly: OK",
            permission_mode: "read-only",
            approval_policy: "never",
            skip_log: true,
            timeout_seconds: 60,
          })
        : Promise.resolve({ ok: false, error: "Not installed" }),
    ]);
    status.live_probe = {
      claude: { ok: claudeProbe.ok, result: claudeProbe.result ?? null, duration_ms: claudeProbe.duration_ms ?? null, error: claudeProbe.error ?? null },
      deepseek: { ok: dshProbe.ok, result: dshProbe.result ?? null, duration_ms: dshProbe.duration_ms ?? null, error: dshProbe.error ?? null },
    };
    status.ok = Boolean(claudeProbe.ok && dshProbe.ok);
  }

  return status;
}

async function handleAskBoth(args = {}) {
  const shared = typeof args.prompt === "string" ? args.prompt : "";
  const claudePrompt = typeof args.claude_prompt === "string" && args.claude_prompt.trim() ? args.claude_prompt : shared;
  const deepseekPrompt =
    typeof args.deepseek_prompt === "string" && args.deepseek_prompt.trim() ? args.deepseek_prompt : shared;

  if (!claudePrompt.trim() || !deepseekPrompt.trim()) {
    return {
      ok: false,
      error: "Provide `prompt` (shared) or both `claude_prompt` and `deepseek_prompt`.",
    };
  }

  const mode = args.permission_mode ?? "read-only";
  let claudeMode = "plan";
  let dshMode = "read-only";
  if (mode === "workspace-write" || mode === "acceptEdits") {
    claudeMode = "acceptEdits";
    dshMode = "workspace-write";
  } else if (mode !== "read-only" && mode !== "plan") {
    return {
      ok: false,
      error: `Invalid permission_mode "${mode}". Allowed: read-only, plan, workspace-write, acceptEdits.`,
    };
  }

  const [claude, deepseek] = await Promise.all([
    runClaude({
      prompt: claudePrompt,
      cwd: args.cwd,
      model: args.claude_model,
      permission_mode: claudeMode,
      timeout_seconds: args.timeout_seconds,
    }),
    runDeepSeek({
      prompt: deepseekPrompt,
      cwd: args.cwd,
      model: args.deepseek_model,
      permission_mode: dshMode,
      approval_policy: "never",
      timeout_seconds: args.timeout_seconds,
    }),
  ]);

  return {
    ok: Boolean(claude.ok || deepseek.ok),
    all_ok: Boolean(claude.ok && deepseek.ok),
    claude,
    deepseek,
  };
}

async function handleReviseWorkerTask(args = {}) {
  const {
    worker,
    session_id: sessionId,
    audit_feedback: auditFeedback,
    acceptance_criteria: criteria,
    round: rawRound,
    include_desktop_skills: includeDesktopSkills,
  } = args;
  if (worker !== "claude" && worker !== "deepseek") {
    return { ok: false, error: 'worker must be "claude" or "deepseek".' };
  }
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
    return { ok: false, error: "Valid session_id is required to revise a worker task." };
  }
  if (typeof auditFeedback !== "string" || !auditFeedback.trim()) {
    return { ok: false, error: "audit_feedback must be a non-empty string." };
  }

  let round;
  if (rawRound !== undefined && rawRound !== null) {
    if (typeof rawRound !== "number" || !Number.isInteger(rawRound) || rawRound < 1) {
      return { ok: false, error: "round must be a positive integer (>= 1)." };
    }
    round = rawRound;
  }
  const roundLabel = round !== undefined ? ` (Round ${round})` : "";

  const lines = [
    `PM AUDIT & SELF-IMPROVEMENT LOOP${roundLabel}`,
    "",
    "Review your previous output in this session and produce a complete revised version addressing every point below.",
    "",
    "Audit feedback:",
    auditFeedback.trim(),
  ];

  if (Array.isArray(criteria) && criteria.length > 0) {
    lines.push("", "Acceptance criteria:");
    for (const item of criteria) {
      if (typeof item === "string" && item.trim()) {
        lines.push(`- ${item.trim()}`);
      }
    }
  } else if (typeof criteria === "string" && criteria.trim()) {
    lines.push("", "Acceptance criteria:", criteria.trim());
  }

  lines.push("", "Return the full revised deliverable directly.");
  const directive = lines.join("\n");

  if (worker === "claude") {
    return runClaude({
      prompt: directive,
      cwd: args.cwd,
      session_id: sessionId,
      permission_mode: args.permission_mode ?? "plan",
      include_desktop_skills: includeDesktopSkills,
      round,
      timeout_seconds: args.timeout_seconds,
    });
  }

  return runDeepSeek({
    prompt: directive,
    cwd: args.cwd,
    session_id: sessionId,
    permission_mode: args.permission_mode ?? "read-only",
    approval_policy: "never",
    round,
    timeout_seconds: args.timeout_seconds,
  });
}

const TOOLS = [
  {
    name: "workers_status",
    description:
      "Check resolved paths, versions, and availability of locally installed Claude Code and DeepSeek Harness CLIs. Optionally run a quick live OK ping on both workers.",
    inputSchema: {
      type: "object",
      properties: {
        live_probe: {
          type: "boolean",
          description: "If true, runs a quick read-only 'Reply with exactly: OK' ping against both CLIs in parallel.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ask_claude",
    description:
      "Delegate a task to the local Claude Code CLI (reusing its own local config/credentials). Returns result text and session_id for follow-up revisions.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "Task prompt sent to Claude Code via stdin." },
        cwd: { type: "string", description: "Working directory for the worker. Defaults to server cwd." },
        session_id: { type: "string", description: "Existing Claude session_id to resume." },
        permission_mode: {
          type: "string",
          enum: ["plan", "acceptEdits", "dontAsk", "default"],
          description: 'Defaults to "plan" (read-only). Use "acceptEdits" only when file edits are explicitly required.',
        },
        model: { type: "string", description: "Optional model identifier passed via --model." },
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] },
        append_system_prompt: { type: "string", description: "Optional instructions appended to Claude's system prompt." },
        add_dirs: { type: "array", items: { type: "string" }, description: "Extra directories Claude may access." },
        persist_session: {
          type: "boolean",
          description: "Defaults to true so session_id can be resumed with revise_worker_task.",
        },
        include_desktop_skills: {
          type: "boolean",
          description: "Defaults to true. Automatically attaches Claude Desktop's local skills plugin via --plugin-dir.",
        },
        timeout_seconds: { type: "number", description: "Timeout in seconds (10-1800, default 300)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ask_deepseek",
    description:
      "Delegate a task to the local DeepSeek Harness CLI (`dsh --profile headless`, reusing its own local config/credentials). Returns result text and session_id for follow-up revisions.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "Task prompt sent to DeepSeek Harness via stdin." },
        cwd: { type: "string", description: "Working directory for the worker. Defaults to server cwd." },
        session_id: { type: "string", description: "Existing DeepSeek Harness sessionId to resume." },
        permission_mode: {
          type: "string",
          enum: Array.from(DSH_ALLOWED_MODES),
          description: 'Defaults to "read-only". Use "workspace-write" only when file edits are explicitly required. ("danger-full-access" is disabled unless DSH_ALLOW_DANGEROUS_ACCESS=1.)',
        },
        approval_policy: {
          type: "string",
          enum: ["ask", "never"],
          description: 'Defaults to "never" for non-interactive headless runs.',
        },
        model: { type: "string", description: "Optional model override via temporary --patch (uses DSH_MODEL_PROVIDER, default: freellmapi)." },
        add_dirs: { type: "array", items: { type: "string" }, description: "Extra directories writable under workspace-write." },
        timeout_seconds: { type: "number", description: "Timeout in seconds (10-1800, default 300)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ask_both",
    description:
      "Run Claude Code and DeepSeek Harness in parallel for second opinions, cross-checks, or competing drafts. Returns both responses and both session_ids.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Shared prompt sent to both workers." },
        claude_prompt: { type: "string", description: "Optional prompt override for Claude Code." },
        deepseek_prompt: { type: "string", description: "Optional prompt override for DeepSeek Harness." },
        cwd: { type: "string", description: "Shared working directory for both workers." },
        claude_model: { type: "string", description: "Optional model override for Claude Code." },
        deepseek_model: { type: "string", description: "Optional model override for DeepSeek Harness." },
        permission_mode: {
          type: "string",
          enum: ["read-only", "plan", "workspace-write", "acceptEdits"],
          description: 'Defaults to "read-only" (maps to Claude "plan" and DeepSeek "read-only").',
        },
        timeout_seconds: { type: "number", description: "Timeout in seconds per worker (10-1800, default 300)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "revise_worker_task",
    description:
      "Resume an existing Claude Code or DeepSeek Harness session with structured PM audit feedback and acceptance criteria for iterative draft improvement.",
    inputSchema: {
      type: "object",
      required: ["worker", "session_id", "audit_feedback"],
      properties: {
        worker: { type: "string", enum: ["claude", "deepseek"] },
        session_id: { type: "string", description: "Session ID returned by a prior ask_claude, ask_deepseek, or ask_both call." },
        audit_feedback: { type: "string", description: "Specific critique, corrections, and changes required." },
        acceptance_criteria: {
          oneOf: [
            { type: "array", items: { type: "string" } },
            { type: "string" },
          ],
          description: "Optional checklist of conditions the revised output must satisfy.",
        },
        cwd: { type: "string", description: "Working directory (match original session cwd when relevant)." },
        permission_mode: { type: "string", description: 'Defaults to "plan" (claude) or "read-only" (deepseek).' },
        round: { type: "integer", minimum: 1, description: "Optional iteration number (1, 2, 3...) logged in session history and included in the revision header." },
        include_desktop_skills: {
          type: "boolean",
          description: "Claude only. Defaults to true. Automatically attaches Claude Desktop's local skills plugin via --plugin-dir.",
        },
        timeout_seconds: { type: "number", description: "Timeout in seconds (10-1800, default 300)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_worker_sessions",
    description: "List recent delegated worker sessions logged by this plugin so prior tasks can be audited or resumed.",
    inputSchema: {
      type: "object",
      properties: {
        worker: { type: "string", enum: ["claude", "deepseek"], description: "Optional filter by worker." },
        limit: { type: "number", description: "Max number of recent entries to return (1-200, default 20)." },
      },
      additionalProperties: false,
    },
  },
];

async function dispatchToolCall(name, args) {
  switch (name) {
    case "workers_status":
      return handleWorkersStatus(args);
    case "ask_claude":
      return runClaude(args || {});
    case "ask_deepseek":
      return runDeepSeek(args || {});
    case "ask_both":
      return handleAskBoth(args || {});
    case "revise_worker_task":
      return handleReviseWorkerTask(args || {});
    case "list_worker_sessions":
      return readSessionRecords(args || {});
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  // Notifications carry no id.
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const protocolVersion =
          typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
        return;
      }
      case "ping": {
        sendResult(id, {});
        return;
      }
      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }
      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (typeof toolName !== "string") {
          sendError(id, -32602, "tools/call requires a string `name`.");
          return;
        }
        const payload = await dispatchToolCall(toolName, toolArgs);
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          isError: !payload?.ok,
        });
        return;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logErr(`Error handling ${method}: ${message}`);
    if (method === "tools/call") {
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }, null, 2) }],
        isError: true,
      });
    } else {
      sendError(id, -32603, message);
    }
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const newlineIdx = buffer.indexOf("\n");
    if (newlineIdx === -1) break;
    const rawLine = buffer.slice(0, newlineIdx).trim();
    buffer = buffer.slice(newlineIdx + 1);
    if (!rawLine) continue;
    let parsed;
    try {
      parsed = JSON.parse(rawLine);
    } catch (err) {
      logErr(`Invalid JSON on stdin: ${err instanceof Error ? err.message : String(err)}`);
      sendError(null, -32700, "Parse error");
      continue;
    }
    // Dispatch without blocking stdin so parallel tool calls run concurrently.
    void handleRequest(parsed);
  }
});

process.stdin.on("end", () => {
  // Let any in-flight responses finish writing before exiting naturally.
});

process.stdin.on("error", (err) => {
  logErr(`stdin error: ${err instanceof Error ? err.message : String(err)}`);
});

logErr(`MCP server started (pluginDir=${PLUGIN_DIR})`);
