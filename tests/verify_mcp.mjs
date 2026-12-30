#!/usr/bin/env node
/**
 * End-to-end stdio MCP verification test for local-ai-workers.
 *
 * Modes:
 *   node tests/verify_mcp.mjs --offline   Verify MCP handshake, tools/list, workers_status schema, and list_worker_sessions.
 *   node tests/verify_mcp.mjs             Run full live E2E checks against installed worker CLIs.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "server", "index.mjs");
const OFFLINE = process.argv.includes("--offline");

class McpClient {
  constructor(serverPath, env = process.env) {
    this.child = spawn(process.execPath, [serverPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderrLogs = [];

    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");

    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      while (true) {
        const idx = this.buffer.indexOf("\n");
        if (idx === -1) break;
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          throw new Error(`Non-JSON line written to stdout: ${line}`);
        }
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
          else entry.resolve(msg.result);
        }
      }
    });

    this.child.stderr.on("data", (chunk) => {
      this.stderrLogs.push(chunk);
    });
  }

  request(method, params = {}, timeoutMs = 120000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method} (id=${id})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async callTool(name, args = {}) {
    const res = await this.request("tools/call", { name, arguments: args });
    assert.ok(Array.isArray(res.content) && res.content.length > 0, `${name} returned empty content`);
    const data = JSON.parse(res.content[0].text);
    return { isError: Boolean(res.isError), data };
  }

  close() {
    this.child.stdin.end();
    this.child.kill();
  }
}

async function main() {
  const client = new McpClient(SERVER_PATH);
  try {
    console.log("1) initialize...");
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify_mcp", version: "1.0.0" },
    });
    assert.equal(init.serverInfo.name, "local-ai-workers");
    assert.equal(init.serverInfo.version, "1.0.0");
    console.log("   OK:", init.serverInfo);

    console.log("2) tools/list...");
    const listed = await client.request("tools/list", {});
    const toolNames = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "ask_both",
      "ask_claude",
      "ask_deepseek",
      "list_worker_sessions",
      "revise_worker_task",
      "workers_status",
    ]);
    console.log("   OK:", toolNames.join(", "));

    console.log("3) workers_status (schema & discovery)...");
    const status = await client.callTool("workers_status", {});
    assert.equal(typeof status.data.ok, "boolean");
    assert.equal(typeof status.data.claude?.available, "boolean");
    assert.equal(typeof status.data.deepseek?.available, "boolean");
    assert.equal(typeof status.data.claude?.desktop_skills?.count, "number");
    assert.equal(typeof status.data.deepseek?.desktop_skills?.count, "number");
    assert.equal(typeof status.data.sessions_log, "string");
    console.log(
      "   OK: claude =",
      status.data.claude.available ? `${status.data.claude.version ?? "installed"} (${status.data.claude.desktop_skills.count} desktop skills)` : "not installed",
      "| deepseek =",
      status.data.deepseek.available ? `${status.data.deepseek.version ?? "installed"} (${status.data.deepseek.desktop_skills.count} desktop skills)` : "not installed"
    );

    console.log("4) list_worker_sessions...");
    const sessions = await client.callTool("list_worker_sessions", { limit: 10 });
    assert.equal(sessions.isError, false);
    assert.equal(sessions.data.ok, true);
    assert.ok(Array.isArray(sessions.data.sessions));
    console.log("   OK: logged count =", sessions.data.count);

    console.log("4b) security guards (offline)...");
    const dangerRes = await client.callTool("ask_deepseek", {
      prompt: "hi",
      permission_mode: "danger-full-access",
    });
    assert.equal(dangerRes.isError, true, "danger-full-access should be rejected by default");
    assert.match(dangerRes.data.error, /Invalid permission_mode/i);

    const missingDirRes = await client.callTool("ask_claude", {
      prompt: "hi",
      add_dirs: ["/__definitely_missing_dir_xyz__"],
    });
    assert.equal(missingDirRes.isError, true, "nonexistent add_dirs should be rejected");

    const badSessionRes = await client.callTool("ask_claude", {
      prompt: "hi",
      session_id: "bad;whoami",
    });
    assert.equal(badSessionRes.isError, true, "invalid session_id should be rejected");
    assert.match(badSessionRes.data.error, /Invalid session_id format/i);

    const badProfileClient = new McpClient(SERVER_PATH, { ...process.env, DSH_PROFILE: "bad&whoami" });
    try {
      await badProfileClient.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "verify_mcp_sec", version: "1.0.0" },
      });
      const badProfileRes = await badProfileClient.callTool("ask_deepseek", { prompt: "hi" });
      assert.equal(badProfileRes.isError, true, "invalid DSH_PROFILE should be rejected");
      assert.match(badProfileRes.data.error, /Invalid DSH_PROFILE/i);
    } finally {
      badProfileClient.close();
    }
    console.log("   OK: danger-full-access blocked, add_dirs validated, session_id validated, DSH_PROFILE validated");

    if (OFFLINE) {
      console.log("\nOFFLINE CHECKS PASSED");
      return;
    }

    const hasClaude = status.data.claude.available;
    const hasDeepSeek = status.data.deepseek.available;
    if (!hasClaude && !hasDeepSeek) {
      throw new Error("Neither Claude Code CLI nor DeepSeek Harness CLI is installed. Run with --offline for protocol-only checks.");
    }

    let claudeRes = null;
    let dshRes = null;

    if (hasClaude) {
      console.log("5) ask_claude...");
      claudeRes = await client.callTool("ask_claude", {
        prompt: "Reply with exactly: MCP_CLAUDE_PASS",
        timeout_seconds: 60,
      });
      assert.equal(claudeRes.isError, false, `ask_claude error: ${JSON.stringify(claudeRes.data)}`);
      assert.ok(claudeRes.data.session_id, "ask_claude missing session_id");
      assert.match(claudeRes.data.result, /MCP_CLAUDE_PASS/);
      console.log("   OK: sid =", claudeRes.data.session_id, "| result =", JSON.stringify(claudeRes.data.result));
    } else {
      console.log("5) ask_claude... SKIPPED (not installed)");
    }

    if (hasDeepSeek) {
      console.log("6) ask_deepseek...");
      dshRes = await client.callTool("ask_deepseek", {
        prompt: "Reply with exactly: MCP_DSH_PASS",
        timeout_seconds: 60,
      });
      assert.equal(dshRes.isError, false, `ask_deepseek error: ${JSON.stringify(dshRes.data)}`);
      assert.ok(dshRes.data.session_id, "ask_deepseek missing session_id");
      assert.match(dshRes.data.result, /MCP_DSH_PASS/);
      console.log("   OK: sid =", dshRes.data.session_id, "| result =", JSON.stringify(dshRes.data.result));
    } else {
      console.log("6) ask_deepseek... SKIPPED (not installed)");
    }

    console.log("7) revise_worker_task...");
    const reviseJobs = [];
    if (claudeRes) {
      reviseJobs.push(
        client
          .callTool("revise_worker_task", {
            worker: "claude",
            session_id: claudeRes.data.session_id,
            round: 2,
            audit_feedback: "Append _REVISED to the exact token you replied with previously.",
            acceptance_criteria: ["Reply with only the updated token"],
            timeout_seconds: 60,
          })
          .then((res) => {
            assert.equal(res.isError, false, `revise claude failed: ${JSON.stringify(res.data)}`);
            assert.match(res.data.result, /MCP_CLAUDE_PASS_REVISED/);
            return `claude=${JSON.stringify(res.data.result)}`;
          })
      );
    }
    if (dshRes) {
      reviseJobs.push(
        client
          .callTool("revise_worker_task", {
            worker: "deepseek",
            session_id: dshRes.data.session_id,
            round: 2,
            audit_feedback: "Append _REVISED to the exact token you replied with previously.",
            acceptance_criteria: ["Reply with only the updated token"],
            timeout_seconds: 60,
          })
          .then((res) => {
            assert.equal(res.isError, false, `revise deepseek failed: ${JSON.stringify(res.data)}`);
            assert.match(res.data.result, /MCP_DSH_PASS_REVISED/);
            return `deepseek=${JSON.stringify(res.data.result)}`;
          })
      );
    }
    const reviseResults = await Promise.all(reviseJobs);
    console.log("   OK:", reviseResults.join(" | "));

    if (hasClaude && hasDeepSeek) {
      console.log("8) ask_both (parallel)...");
      const both = await client.callTool("ask_both", {
        prompt: "Reply with exactly: BOTH_OK",
        timeout_seconds: 60,
      });
      assert.equal(both.isError, false, `ask_both failed: ${JSON.stringify(both.data)}`);
      assert.equal(both.data.all_ok, true, `ask_both not all_ok: ${JSON.stringify(both.data)}`);
      assert.match(both.data.claude.result, /BOTH_OK/);
      assert.match(both.data.deepseek.result, /BOTH_OK/);
      console.log("   OK: claude & deepseek both replied BOTH_OK");
    } else {
      console.log("8) ask_both... SKIPPED (requires both CLIs)");
    }

    console.log("\nALL LIVE CHECKS PASSED");
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error("\nVERIFY FAILED:", err);
  process.exit(1);
});
