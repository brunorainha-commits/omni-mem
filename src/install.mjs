#!/usr/bin/env node
// omni-mem v2.0: One-command cross-platform installer for Antigravity, Claude Code, and OpenAI Codex
// Usage: node src/install.mjs [--dry-run] [--only antigravity,claude,codex] [--backfill]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HOME = os.homedir();
const TARGET_PLUGIN_DIR = path.join(HOME, ".gemini", "config", "plugins", "omni-mem");

function parseArgs(argv) {
  const opts = {
    dryRun: argv.includes("--dry-run"),
    backfill: argv.includes("--backfill"),
    targets: new Set(["antigravity", "claude", "codex"]),
  };
  const onlyIdx = argv.indexOf("--only");
  if (onlyIdx !== -1 && argv[onlyIdx + 1]) {
    opts.targets = new Set(
      argv[onlyIdx + 1]
        .split(",")
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean)
    );
  }
  return opts;
}

function backupFile(filePath, dryRun) {
  if (!fs.existsSync(filePath)) return null;
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const bak = `${filePath}.pre-omnimem-${ts}.bak`;
  if (!dryRun) fs.copyFileSync(filePath, bak);
  return bak;
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function posixPath(p) {
  return p.replace(/\\/g, "/");
}

function ensureHookEntry(list, eventCmd) {
  const arr = Array.isArray(list) ? [...list] : [];
  const exists = arr.some((group) =>
    Array.isArray(group?.hooks) &&
    group.hooks.some((h) => String(h?.command || "").includes("omni-mem"))
  );
  if (exists) return arr;
  arr.push({
    matcher: "",
    hooks: [{ type: "command", command: eventCmd, timeout: 10 }],
  });
  return arr;
}

function installAntigravity(dryRun) {
  const sameDir =
    path.resolve(REPO_ROOT).toLowerCase() === path.resolve(TARGET_PLUGIN_DIR).toLowerCase();
  if (sameDir) {
    return { status: "already_in_place", path: TARGET_PLUGIN_DIR };
  }
  if (!dryRun) {
    copyDirRecursive(REPO_ROOT, TARGET_PLUGIN_DIR);
  }
  return { status: dryRun ? "would_copy" : "installed", path: TARGET_PLUGIN_DIR };
}

function installClaude(installDir, dryRun) {
  const claudeDir = path.join(HOME, ".claude");
  const settingsPath = path.join(claudeDir, "settings.json");
  const claudeJsonPath = path.join(HOME, ".claude.json");
  const hookScript = posixPath(path.join(installDir, "src", "hook.mjs"));
  const mcpScript = path.join(installDir, "src", "mcp-server.mjs");

  const result = { settings: "", mcp: "" };

  // 1. Hooks in ~/.claude/settings.json
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    backupFile(settingsPath, dryRun);
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  }
  settings.hooks = settings.hooks || {};
  for (const ev of ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact"]) {
    const cmd = `node --no-warnings "${hookScript}" --agent claude --event ${ev}`;
    settings.hooks[ev] = ensureHookEntry(settings.hooks[ev], cmd);
  }
  if (!dryRun) {
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
  }
  result.settings = dryRun ? `would_update:${settingsPath}` : `updated:${settingsPath}`;

  // 2. MCP Server in ~/.claude.json
  let cj = {};
  if (fs.existsSync(claudeJsonPath)) {
    backupFile(claudeJsonPath, dryRun);
    cj = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
  }
  cj.mcpServers = cj.mcpServers || {};
  cj.mcpServers["omni-mem"] = {
    command: process.execPath,
    args: ["--no-warnings", mcpScript],
  };
  if (!dryRun) {
    fs.writeFileSync(claudeJsonPath, JSON.stringify(cj, null, 2) + "\n", "utf8");
  }
  result.mcp = dryRun ? `would_update:${claudeJsonPath}` : `updated:${claudeJsonPath}`;
  return result;
}

function installCodex(installDir, dryRun) {
  const codexDir = path.join(HOME, ".codex");
  const hooksPath = path.join(codexDir, "hooks.json");
  const configPath = path.join(codexDir, "config.toml");
  const hookScript = posixPath(path.join(installDir, "src", "hook.mjs"));
  const mcpScript = path.join(installDir, "src", "mcp-server.mjs");

  const result = { hooks: "", config: "" };

  // 1. Strict HooksFile (~/.codex/hooks.json — only description + hooks!)
  let hooksObj = {
    description: "Omni-Mem autonomous cross-agent persistent memory hooks",
    hooks: {},
  };
  if (fs.existsSync(hooksPath)) {
    backupFile(hooksPath, dryRun);
    hooksObj = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    hooksObj.hooks = hooksObj.hooks || {};
  }

  const addCodexHook = (ev, matcher, statusMessage) => {
    const arr = Array.isArray(hooksObj.hooks[ev]) ? [...hooksObj.hooks[ev]] : [];
    const exists = arr.some(
      (g) =>
        Array.isArray(g?.hooks) &&
        g.hooks.some((h) => String(h?.command || "").includes("omni-mem"))
    );
    if (!exists) {
      const handler = {
        type: "command",
        command: `node --no-warnings "${hookScript}" --agent codex --event ${ev}`,
        timeout: ev === "UserPromptSubmit" ? 5 : 10,
      };
      if (statusMessage) handler.statusMessage = statusMessage;
      const group = matcher ? { matcher, hooks: [handler] } : { hooks: [handler] };
      arr.push(group);
    }
    hooksObj.hooks[ev] = arr;
  };

  addCodexHook("SessionStart", "startup|resume", "Omni-Mem: loading cross-agent memory");
  addCodexHook("UserPromptSubmit", null, null);
  addCodexHook("Stop", null, null);
  addCodexHook("PreCompact", null, null);

  if (!dryRun) {
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(hooksPath, JSON.stringify(hooksObj, null, 2) + "\n", "utf8");
  }
  result.hooks = dryRun ? `would_update:${hooksPath}` : `updated:${hooksPath}`;

  // 2. [features] hooks = true + [mcp_servers.omni-mem] in ~/.codex/config.toml
  let toml = "";
  if (fs.existsSync(configPath)) {
    backupFile(configPath, dryRun);
    toml = fs.readFileSync(configPath, "utf8");
  }
  let changed = false;
  if (!/\[features\][\s\S]*?\bhooks\s*=\s*true/.test(toml)) {
    if (/\[features\]/.test(toml)) {
      toml = toml.replace(/\[features\]/, "[features]\nhooks = true");
    } else {
      toml = toml.trimEnd() + "\n\n[features]\nhooks = true\n";
    }
    changed = true;
  }
  if (!/\[mcp_servers\.omni-mem\]/.test(toml)) {
    const cmdEsc = process.execPath.replace(/\\/g, "\\\\");
    const mcpEsc = mcpScript.replace(/\\/g, "\\\\");
    toml =
      toml.trimEnd() +
      `\n\n[mcp_servers.omni-mem]\ncommand = "${cmdEsc}"\nargs = ["--no-warnings", "${mcpEsc}"]\n`;
    changed = true;
  }
  if (changed && !dryRun) {
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(configPath, toml, "utf8");
  }
  result.config = changed
    ? dryRun
      ? `would_update:${configPath}`
      : `updated:${configPath}`
    : `already_configured:${configPath}`;
  return result;
}

async function main() {
  const opts = parseArgs(process.argv);
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) {
    console.error(`Omni-Mem requires Node.js >= 22.5 (built-in node:sqlite). Detected: ${process.version}`);
    process.exit(1);
  }

  const installDir = opts.targets.has("antigravity") ? TARGET_PLUGIN_DIR : REPO_ROOT;
  const summary = {
    nodeVersion: process.version,
    dryRun: opts.dryRun,
    installDir,
    results: {},
    notes: [],
  };

  if (opts.targets.has("antigravity")) {
    summary.results.antigravity = installAntigravity(opts.dryRun);
  }
  if (opts.targets.has("claude")) {
    summary.results.claude = installClaude(installDir, opts.dryRun);
  }
  if (opts.targets.has("codex")) {
    summary.results.codex = installCodex(installDir, opts.dryRun);
    summary.notes.push(
      "Codex Desktop: open Settings -> Hooks and approve/trust the 4 Omni-Mem hooks (SessionStart, UserPromptSubmit, Stop, PreCompact); Codex keeps new hooks in trustStatus=untrusted until approved."
    );
  }

  console.log(JSON.stringify(summary, null, 2));
  if (!opts.dryRun) {
    const codexStep = opts.targets.has("codex")
      ? `\n  Codex Desktop: open Settings -> Hooks and click Trust on the 4 Omni-Mem hooks (SessionStart, UserPromptSubmit, Stop, PreCompact)`
      : "";
    console.log(
      `\nNext steps:${codexStep}\n  node --no-warnings "${path.join(installDir, "src", "cli.mjs")}" doctor\n  node --no-warnings "${path.join(installDir, "src", "cli.mjs")}" ingest-history 30\n`
    );
  }
}

main();
