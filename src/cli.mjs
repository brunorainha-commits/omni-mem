#!/usr/bin/env node
// omni-mem: Operator CLI (status, search, save, forget, timeline, ingest-history, prune, sync-agents-md, doctor)
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  auditMemories,
  closeDb,
  completeTodo,
  forgetMemory,
  getBootContext,
  getMemoryDriftMap,
  getSessionState,
  getStats,
  getTimeline,
  openDb,
  pruneStaleMemories,
  restoreMemory,
  runGarbageCollection,
  saveMemory,
  searchMemories,
  upsertProject,
  upsertSessionState,
} from "./db.mjs";
import { generateDashboard } from "./dashboard.mjs";
import { distillProject } from "./distiller.mjs";
import { harvestEventsIntoDb } from "./extractor.mjs";
import { parseTranscriptLines, readTranscriptDelta } from "./parsers.mjs";
import {
  DB_PATH,
  GLOBAL_PROJECT_KEY,
  HOME_DIR,
  LOG_DIR,
  loadConfig,
  resolveProject,
} from "./paths.mjs";
import { renderSessionStartContext, syncAgentsMdBlock } from "./renderer.mjs";

function collectFilesRecursive(dir, predicate, maxDepth = 4, depth = 0, out = []) {
  if (depth > maxDepth || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      collectFilesRecursive(full, predicate, maxDepth, depth + 1, out);
    } else if (e.isFile() && predicate(full, e.name)) {
      out.push(full);
    }
  }
  return out;
}

function ingestHistory(db, { maxPerAgent = 25 } = {}) {
  const report = {
    antigravity: { files: 0, harvested: 0, memories: 0 },
    claude: { files: 0, harvested: 0, memories: 0 },
    codex: { files: 0, harvested: 0, memories: 0 },
  };

  // 1. Antigravity transcripts (prefer transcript_full.jsonl to match Antigravity live hook cursor)
  const agyBrain = path.join(HOME_DIR, ".gemini", "antigravity", "brain");
  const agyFiles = collectFilesRecursive(
    agyBrain,
    (full, name) =>
      name === "transcript_full.jsonl" ||
      (name === "transcript.jsonl" &&
        !fs.existsSync(path.join(path.dirname(full), "transcript_full.jsonl"))),
    3
  )
    .map((f) => ({ f, mtime: fs.statSync(f).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxPerAgent);

  for (const { f, mtime } of agyFiles) {
    report.antigravity.files++;
    const rel = path.relative(agyBrain, f);
    const convId = rel.split(path.sep)[0] || path.basename(path.dirname(f));
    const prev = getSessionState(db, convId);
    const { lines, nextByteOffset } = readTranscriptDelta(f, prev?.byte_offset || 0);
    if (!lines.length) continue;

    // Detect workspace path from parsed Antigravity transcript entries (SessionStart snapshot or file tool paths)
    let detectedWs = "";
    for (const l of lines.slice(0, 20)) {
      try {
        const obj = JSON.parse(l);
        if (typeof obj?.content === "string") {
          const m = /Workspace:\s*([A-Za-z]:[\\/][^\r\n<"]+)/i.exec(obj.content);
          if (m) {
            detectedWs = m[1].trim();
            break;
          }
        }
        if (Array.isArray(obj?.tool_calls)) {
          for (const tc of obj.tool_calls) {
            const rawPath = tc?.args?.Path || tc?.args?.cwd || tc?.args?.path || "";
            const unq = String(rawPath).replace(/^"+|"+$/g, "").replace(/\\\\/g, "\\");
            const projMatch = /^([A-Za-z]:\\(?:Documents\\(?:Projetos|Projects)|Users\\[^\\]+\\(?:Projects|Documents\\(?:Projects|Projetos)|dev|code|workspace))\\[^\\]+)/i.exec(unq);
            if (projMatch) {
              detectedWs = projMatch[1];
              break;
            }
          }
        }
        if (detectedWs) break;
      } catch {
        // ignore unparseable line
      }
    }
    const proj = resolveProject(detectedWs);
    const events = parseTranscriptLines(lines, { agent: "antigravity", projectRoot: proj.rootPath });
    const res = harvestEventsIntoDb(db, {
      events,
      project: proj,
      agent: "antigravity",
      sessionId: convId,
      priorState: prev,
      timestamp: events.lastTimestamp || mtime,
    });
    upsertSessionState(db, {
      sessionId: convId,
      agent: "antigravity",
      projectKey: proj.projectKey,
      transcriptPath: f,
      byteOffset: nextByteOffset,
      goal: res.mergedState?.goal ?? prev?.goal ?? "",
      summary: res.mergedState?.summary ?? prev?.summary ?? "",
      filesTouched: res.mergedState?.filesTouched ?? prev?.filesTouched ?? [],
      commands: res.mergedState?.commands ?? prev?.commands ?? [],
      errorsSeen: res.mergedState?.errorsSeen ?? prev?.errorsSeen ?? [],
    });
    if (res.saved > 0 || res.sessionUpdated) {
      report.antigravity.harvested++;
      report.antigravity.memories += res.saved + (res.sessionUpdated ? 1 : 0);
    }
  }

  // 2. Claude Code transcripts
  const claudeProjs = path.join(HOME_DIR, ".claude", "projects");
  const claudeFiles = collectFilesRecursive(
    claudeProjs,
    (full, name) =>
      name.endsWith(".jsonl") && !full.includes("claude-mem-observer-sessions"),
    3
  )
    .map((f) => ({ f, mtime: fs.statSync(f).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxPerAgent);

  for (const { f, mtime } of claudeFiles) {
    report.claude.files++;
    const sessionId = path.basename(f, ".jsonl");
    const prev = getSessionState(db, sessionId);
    const { lines, nextByteOffset } = readTranscriptDelta(f, prev?.byte_offset || 0);
    if (!lines.length) continue;

    const events = parseTranscriptLines(lines, { agent: "claude", projectRoot: "" });
    const proj = resolveProject(events.detectedCwd);
    const res = harvestEventsIntoDb(db, {
      events,
      project: proj,
      agent: "claude",
      sessionId,
      priorState: prev,
      timestamp: events.lastTimestamp || mtime,
    });
    upsertSessionState(db, {
      sessionId,
      agent: "claude",
      projectKey: proj.projectKey,
      transcriptPath: f,
      byteOffset: nextByteOffset,
      goal: res.mergedState?.goal ?? prev?.goal ?? "",
      summary: res.mergedState?.summary ?? prev?.summary ?? "",
      filesTouched: res.mergedState?.filesTouched ?? prev?.filesTouched ?? [],
      commands: res.mergedState?.commands ?? prev?.commands ?? [],
      errorsSeen: res.mergedState?.errorsSeen ?? prev?.errorsSeen ?? [],
    });
    if (res.saved > 0 || res.sessionUpdated) {
      report.claude.harvested++;
      report.claude.memories += res.saved + (res.sessionUpdated ? 1 : 0);
    }
  }

  // 3. Codex rollout transcripts (skipping guardian_review subagent rollouts)
  const codexSessions = path.join(HOME_DIR, ".codex", "sessions");
  const codexFiles = collectFilesRecursive(
    codexSessions,
    (full, name) => name.endsWith(".jsonl"),
    5
  )
    .map((f) => ({ f, mtime: fs.statSync(f).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxPerAgent * 2);

  let codexProcessed = 0;
  for (const { f, mtime } of codexFiles) {
    if (codexProcessed >= maxPerAgent) break;
    // Fast header check to skip guardian_review subagents
    let head = "";
    try {
      const fd = fs.openSync(f, "r");
      const b = Buffer.allocUnsafe(600);
      const n = fs.readSync(fd, b, 0, 600, 0);
      fs.closeSync(fd);
      head = b.subarray(0, n).toString("utf8");
    } catch {
      continue;
    }
    if (head.includes('"guardian_review"')) continue;

    codexProcessed++;
    report.codex.files++;
    const sessionId = path.basename(f, ".jsonl");
    const prev = getSessionState(db, sessionId);
    const { lines, nextByteOffset } = readTranscriptDelta(f, prev?.byte_offset || 0);
    if (!lines.length) continue;

    const events = parseTranscriptLines(lines, { agent: "codex", projectRoot: "" });
    if (events.isGuardianOrInternal) continue;
    const proj = resolveProject(events.detectedCwd);
    const res = harvestEventsIntoDb(db, {
      events,
      project: proj,
      agent: "codex",
      sessionId,
      priorState: prev,
      timestamp: events.lastTimestamp || mtime,
    });
    upsertSessionState(db, {
      sessionId,
      agent: "codex",
      projectKey: proj.projectKey,
      transcriptPath: f,
      byteOffset: nextByteOffset,
      goal: res.mergedState?.goal ?? prev?.goal ?? "",
      summary: res.mergedState?.summary ?? prev?.summary ?? "",
      filesTouched: res.mergedState?.filesTouched ?? prev?.filesTouched ?? [],
      commands: res.mergedState?.commands ?? prev?.commands ?? [],
      errorsSeen: res.mergedState?.errorsSeen ?? prev?.errorsSeen ?? [],
    });
    if (res.saved > 0 || res.sessionUpdated) {
      report.codex.harvested++;
      report.codex.memories += res.saved + (res.sessionUpdated ? 1 : 0);
    }
  }

  return report;
}

function runDoctor(db) {
  const checks = [];
  const checkFile = (label, p, needle = "") => {
    const exists = fs.existsSync(p);
    let wired = exists;
    if (exists && needle) {
      try {
        wired = fs.readFileSync(p, "utf8").includes(needle);
      } catch {
        wired = false;
      }
    }
    checks.push({ label, path: p, exists, wired });
  };

  checkFile("SQLite DB", DB_PATH);
  checkFile(
    "Antigravity Plugin",
    path.join(HOME_DIR, ".gemini", "config", "plugins", "omni-mem", "plugin.json"),
    "omni-mem"
  );
  checkFile(
    "Antigravity Hooks",
    path.join(HOME_DIR, ".gemini", "config", "plugins", "omni-mem", "hooks.json"),
    "SessionStart"
  );
  checkFile(
    "Antigravity MCP",
    path.join(HOME_DIR, ".gemini", "config", "plugins", "omni-mem", "mcp_config.json"),
    "mcp-server.mjs"
  );
  checkFile(
    "Claude Code Hooks",
    path.join(HOME_DIR, ".claude", "settings.json"),
    "omni-mem"
  );
  checkFile(
    "Claude Code MCP",
    path.join(HOME_DIR, ".claude.json"),
    "omni-mem"
  );
  checkFile(
    "Codex Hooks",
    path.join(HOME_DIR, ".codex", "hooks.json"),
    "omni-mem"
  );
  checkFile(
    "Codex MCP & Feature Flag",
    path.join(HOME_DIR, ".codex", "config.toml"),
    "omni-mem"
  );

  // Verify FTS5 roundtrip
  let ftsOk = false;
  try {
    db.prepare(`SELECT COUNT(*) FROM memories_fts`).get();
    ftsOk = true;
  } catch {
    ftsOk = false;
  }

  // Check hook.log for any runtime hook errors
  const hookLogPath = path.join(LOG_DIR, "hook.log");
  let hookLogErrors = 0;
  let lastHookError = "";
  if (fs.existsSync(hookLogPath)) {
    try {
      const lines = fs.readFileSync(hookLogPath, "utf8").split(/\r?\n/).filter((l) => l.startsWith("[20"));
      hookLogErrors = lines.length;
      lastHookError = lines.length ? lines[lines.length - 1] : "";
    } catch {
      // ignore
    }
  }

  return { ftsOk, hookLogErrors, lastHookError, stats: getStats(db), checks };
}

function main() {
  const [, , cmd, ...rest] = process.argv;
  const db = openDb();
  try {
    if (!cmd || cmd === "status") {
      console.log(JSON.stringify(getStats(db), null, 2));
      return;
    }

    if (cmd === "doctor") {
      console.log(JSON.stringify(runDoctor(db), null, 2));
      return;
    }

    if (cmd === "search") {
      const q = rest.join(" ");
      const proj = resolveProject(process.cwd());
      const rows = searchMemories(db, { query: q, projectKey: proj.projectKey, limit: 12 });
      console.log(JSON.stringify(rows, null, 2));
      return;
    }

    if (cmd === "preview") {
      const target = rest[0] || process.cwd();
      const proj = resolveProject(target);
      const boot = getBootContext(db, proj.projectKey, loadConfig(), {
        branch: proj.branch,
        projectRoot: proj.rootPath,
      });
      const ids = [
        ...(boot.openTodos || []),
        ...(boot.projectCore || []),
        ...(boot.recentSessions || []),
      ].map((m) => m.id);
      const driftMap = getMemoryDriftMap(db, ids, proj.rootPath);
      const rendered = renderSessionStartContext({ project: proj, boot, driftMap });
      console.log(rendered.text || "(empty boot context)");
      return;
    }

    if (cmd === "done") {
      const ids = rest.filter((x) => /^\d+$/.test(x)).map(Number);
      const out = ids.map((id) => completeTodo(db, id));
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    if (cmd === "restore") {
      const ids = rest.filter((x) => /^\d+$/.test(x)).map(Number);
      const out = ids.map((id) => restoreMemory(db, id));
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    if (cmd === "report") {
      const openFlag = rest.includes("--open");
      const res = generateDashboard(db);
      console.log(JSON.stringify(res, null, 2));
      if (openFlag && process.platform === "win32") {
        spawn("cmd", ["/c", "start", "", res.path], { detached: true, stdio: "ignore" }).unref();
      }
      return;
    }

    if (cmd === "distill") {
      const force = rest.includes("--force");
      const dirArg = rest.find((x) => !x.startsWith("--")) || process.cwd();
      const proj = resolveProject(dirArg);
      closeDb();
      distillProject(proj.projectKey, { force }).then((r) => {
        console.log(JSON.stringify(r, null, 2));
      });
      return;
    }

    if (cmd === "save") {
      const [kind = "fact", title = "", ...contentParts] = rest;
      const content = contentParts.join(" ") || title;
      const proj = resolveProject(process.cwd());
      upsertProject(db, proj, "manual");
      const res = saveMemory(db, {
        projectKey: proj.projectKey,
        kind,
        title,
        content,
        agent: "manual",
        pinned: kind === "rule" || kind === "preference",
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === "forget") {
      const arg = rest.join(" ");
      const isNum = /^\d+$/.test(arg);
      const res = forgetMemory(db, isNum ? { id: Number(arg) } : { query: arg });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === "timeline") {
      const proj = rest[0] ? resolveProject(rest[0]) : null;
      console.log(
        JSON.stringify(
          getTimeline(db, { projectKey: proj ? proj.projectKey : "", limit: 20 }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "ingest-history") {
      const maxPer = Number(rest[0]) || 25;
      const rep = ingestHistory(db, { maxPerAgent: maxPer });
      rep.gc = runGarbageCollection(db);
      console.log(JSON.stringify(rep, null, 2));
      return;
    }

    if (cmd === "gc" || cmd === "prune") {
      const deep = rest.includes("--deep");
      const gcStats = runGarbageCollection(db, { deep });
      try {
        const dash = generateDashboard(db);
        gcStats.dashboardRefreshed = dash.path;
      } catch {
        // ignore dashboard error during gc
      }
      console.log(JSON.stringify(gcStats, null, 2));
      return;
    }

    if (cmd === "audit") {
      const proj = rest[0] ? resolveProject(rest[0]) : null;
      console.log(
        JSON.stringify(
          auditMemories(db, { projectKey: proj ? proj.projectKey : "" }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "sync-agents-md") {
      const target = rest[0] || process.cwd();
      const proj = resolveProject(target);
      const boot = getBootContext(db, proj.projectKey, loadConfig());
      console.log(JSON.stringify(syncAgentsMdBlock(proj.rootPath, boot), null, 2));
      return;
    }

    console.log(
      "Usage: omnimem <status|doctor|audit [dir]|gc [--deep]|report [--open]|distill [dir] [--force]|search <q>|preview [dir]|save <kind> <title> <content>|done <id...>|forget <id|q>|restore <id...>|timeline [dir]|ingest-history [max]|sync-agents-md [dir]>"
    );
  } finally {
    closeDb();
  }
}

main();
