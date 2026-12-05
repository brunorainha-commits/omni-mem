#!/usr/bin/env node
// omni-mem v2.1: Zero-dependency JSON-RPC 2.0 MCP Server (closes SQLite handle after every call so WAL stays clean!)
import {
  auditMemories,
  closeDb,
  completeTodo,
  findMentionedProjects,
  forgetMemory,
  getBootContext,
  getStats,
  getTimeline,
  openDb,
  restoreMemory,
  runGarbageCollection,
  saveMemory,
  searchMemories,
  upsertProject,
} from "./db.mjs";
import { generateDashboard } from "./dashboard.mjs";
import { GLOBAL_PROJECT_KEY, loadConfig, logError, resolveProject } from "./paths.mjs";
import { syncAgentsMdBlock } from "./renderer.mjs";

const SERVER_INFO = {
  name: "omni-mem",
  version: "2.1.0",
};

const TOOLS = [
  {
    name: "mem_search",
    description:
      "Search persistent cross-agent memory (Antigravity + Claude Code + Codex) using FTS5 BM25 + bilingual synonyms + 3-gram typo rescue + Git branch boost + Ebbinghaus decay.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords, filename, error string, or concept to recall. Omit to list top memories.",
        },
        projectPath: {
          type: "string",
          description: "Optional workspace path to boost/scope results.",
        },
        kinds: {
          type: "array",
          items: {
            type: "string",
            enum: ["rule", "preference", "todo", "architecture", "decision", "bugfix", "fact", "session"],
          },
        },
        limit: { type: "integer", minimum: 1, maximum: 30, default: 10 },
        includeGlobal: { type: "boolean", default: true },
      },
    },
  },
  {
    name: "mem_save",
    description:
      "Explicitly save or pin a durable memory (rule, preference, todo, architecture, decision, bugfix, fact) shared immediately across Antigravity, Claude Code, and Codex. Secrets are auto-redacted and duplicates auto-merged.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["rule", "preference", "todo", "architecture", "decision", "bugfix", "fact"],
        },
        title: { type: "string", description: "Short scannable title (<= 100 chars)." },
        content: { type: "string", description: "Dense technical detail (<= 700 chars)." },
        projectPath: {
          type: "string",
          description: "Workspace path. Omit or pass 'global' for machine-wide preferences/facts.",
        },
        tags: { type: "array", items: { type: "string" } },
        pinned: { type: "boolean", default: false },
        agent: { type: "string", default: "manual" },
      },
      required: ["kind", "title", "content"],
    },
  },
  {
    name: "mem_timeline",
    description:
      "Retrieve chronological cross-agent memory & session handoffs across Antigravity, Claude Code, and Codex.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 40, default: 15 },
      },
    },
  },
  {
    name: "mem_forget",
    description:
      "Archive/remove an outdated, wrong, or superseded memory by numeric ID or matching search query.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        query: { type: "string" },
        projectPath: { type: "string" },
        complete: { type: "boolean", description: "When true with id, marks a todo/open-loop as completed (superseded)." },
      },
    },
  },
  {
    name: "mem_stats",
    description:
      "Inspect omni-mem SQLite DB/WAL health, memory counts by agent/kind, and tracked projects.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "mem_audit",
    description:
      "Audit Omni-Mem health: DB/WAL size, per-project O(1) cap utilization, noise candidates, low-retention memories, and last Auto-GC timestamp.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
      },
    },
  },
  {
    name: "mem_gc",
    description:
      "Run immediate garbage collection: scrub noise, enforce O(1) hard caps, expire stale sessions/todos, purge ghost sessions, refresh HTML dashboard, optimize FTS5, truncate WAL, and incremental vacuum.",
    inputSchema: {
      type: "object",
      properties: {
        deep: { type: "boolean", description: "Immediately purge empty ghost sessions (>60s) and stale temp file relations." },
      },
    },
  },
  {
    name: "mem_report",
    description:
      "Generate an on-demand self-contained interactive HTML memory dashboard (~/.omni-mem/dashboard.html) without starting any HTTP server or daemon.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "mem_sync_agents_md",
    description:
      "Write or refresh a managed <!-- OMNI-MEM:START -->...<!-- OMNI-MEM:END --> memory block inside a project's AGENTS.md.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: { type: "string" },
      },
      required: ["projectPath"],
    },
  },
];

let useContentLengthFraming = false;

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const len = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + "\n");
  }
}

// Always open & close SQLite per call so this long-lived MCP server NEVER locks WAL checkpoints!
function handleToolCall(name, args = {}) {
  const db = openDb();
  try {
    if (name === "mem_search") {
      const proj = args.projectPath ? resolveProject(args.projectPath) : null;
      const extraProjectKeys =
        proj && args.query ? findMentionedProjects(db, args.query, proj.projectKey) : [];
      const results = searchMemories(db, {
        query: args.query || "",
        projectKey: proj ? proj.projectKey : "",
        extraProjectKeys,
        branch: proj ? proj.branch : "",
        kinds: args.kinds || null,
        limit: Math.min(30, Math.max(1, Number(args.limit) || 10)),
        includeGlobal: args.includeGlobal !== false,
        touch: true,
      });
      return {
        count: results.length,
        memories: results.map((m) => ({
          id: m.id,
          kind: m.kind,
          project: m.project_key,
          branch: m.branch || "",
          agent: m.agent,
          pinned: Boolean(m.pinned),
          score: m.score,
          title: m.title,
          content: m.content,
          tags: m.tags,
          updatedAt: new Date(m.updated_at).toISOString(),
        })),
      };
    }

    if (name === "mem_save") {
      const isGlobal = !args.projectPath || String(args.projectPath).toLowerCase() === "global";
      const proj = isGlobal
        ? { projectKey: GLOBAL_PROJECT_KEY, name: "Global", rootPath: "", gitRemote: "", branch: "", headSha: "" }
        : resolveProject(args.projectPath);
      upsertProject(db, proj, args.agent || "manual");
      return saveMemory(db, {
        projectKey: proj.projectKey,
        kind: args.kind,
        title: args.title,
        content: args.content,
        tags: args.tags || [],
        branch: proj.branch || "",
        pinned: Boolean(args.pinned),
        agent: args.agent || "manual",
        salience: args.pinned ? 0.96 : undefined,
      });
    }

    if (name === "mem_timeline") {
      const proj = args.projectPath ? resolveProject(args.projectPath) : null;
      const rows = getTimeline(db, {
        projectKey: proj ? proj.projectKey : "",
        limit: Math.min(40, Math.max(1, Number(args.limit) || 15)),
      });
      return {
        count: rows.length,
        entries: rows.map((m) => ({
          id: m.id,
          kind: m.kind,
          agent: m.agent,
          branch: m.branch || "",
          project: m.project_key,
          title: m.title,
          content: m.content,
          updatedAt: new Date(m.updated_at).toISOString(),
        })),
      };
    }

    if (name === "mem_forget") {
      if (args.complete && args.id !== null && args.id !== undefined) {
        return completeTodo(db, args.id);
      }
      const proj = args.projectPath ? resolveProject(args.projectPath) : null;
      return forgetMemory(db, {
        id: args.id ?? null,
        query: args.query || "",
        projectKey: proj ? proj.projectKey : "",
      });
    }

    if (name === "mem_stats") {
      return getStats(db);
    }

    if (name === "mem_audit") {
      const proj = args.projectPath ? resolveProject(args.projectPath) : null;
      return auditMemories(db, { projectKey: proj ? proj.projectKey : "" });
    }

    if (name === "mem_gc") {
      const res = runGarbageCollection(db, { deep: Boolean(args.deep) });
      try {
        res.dashboardRefreshed = generateDashboard(db).path;
      } catch {
        // ignore
      }
      return res;
    }

    if (name === "mem_report") {
      return generateDashboard(db);
    }

    if (name === "mem_sync_agents_md") {
      const proj = resolveProject(args.projectPath);
      const boot = getBootContext(db, proj.projectKey, loadConfig(), { branch: proj.branch });
      return syncAgentsMdBlock(proj.rootPath, boot);
    }

    if (name === "mem_restore") {
      return restoreMemory(db, args.id);
    }

    throw new Error(`Unknown tool: ${name}`);
  } finally {
    closeDb();
  }
}

function handleRequest(req) {
  if (!req || typeof req !== "object") return;
  const { id, method, params } = req;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      const clientVersion = params?.protocolVersion || "2024-11-05";
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === "ping") {
      sendMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const data = handleToolCall(params?.name, params?.arguments || {});
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          isError: false,
        },
      });
      return;
    }

    sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    logError(`mcp:${method}`, err);
    sendMessage({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify({ error: err?.message || String(err) }) }],
        isError: true,
      },
    });
  }
}

let buffer = Buffer.alloc(0);

function drainBuffer() {
  while (buffer.length > 0) {
    const headStr = buffer.subarray(0, Math.min(buffer.length, 64)).toString("ascii");
    if (/^Content-Length:/i.test(headStr)) {
      useContentLengthFraming = true;
      const sepIdx = buffer.indexOf("\r\n\r\n");
      const sepLen = sepIdx !== -1 ? 4 : 2;
      const altIdx = sepIdx !== -1 ? sepIdx : buffer.indexOf("\n\n");
      if (altIdx === -1) return;
      const header = buffer.subarray(0, altIdx).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        buffer = buffer.subarray(altIdx + sepLen);
        continue;
      }
      const bodyLen = Number.parseInt(m[1], 10);
      const total = altIdx + sepLen + bodyLen;
      if (buffer.length < total) return;
      const body = buffer.subarray(altIdx + sepLen, total).toString("utf8");
      buffer = buffer.subarray(total);
      try {
        handleRequest(JSON.parse(body));
      } catch (e) {
        logError("mcp:parse_cl", e);
      }
      continue;
    }

    const nlIdx = buffer.indexOf(0x0a);
    if (nlIdx === -1) return;
    const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
    buffer = buffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      handleRequest(JSON.parse(line));
    } catch (e) {
      logError("mcp:parse_ndjson", e);
    }
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  drainBuffer();
});

process.stdin.on("end", () => {
  closeDb();
  process.exit(0);
});

process.on("SIGTERM", () => {
  closeDb();
  process.exit(0);
});
