// omni-mem: Incremental JSONL transcript parsers for Antigravity, Claude Code, and OpenAI Codex
import fs from "node:fs";
import { normalizeFsPath, normalizeRelativeFile } from "./paths.mjs";
import { cleanText, stripInjectedWrappers } from "./redact.mjs";

const MAX_READ_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB cap per incremental read
const MAX_LINE_PARSE_BYTES = 350 * 1024; // Skip giant blob lines (e.g. Claude prompt_snapshot / Codex encrypted compaction)

export function readTranscriptDelta(transcriptPath, startByteOffset = 0) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { lines: [], nextByteOffset: startByteOffset, fileSize: 0 };
  }
  const st = fs.statSync(transcriptPath);
  const fileSize = st.size;
  if (fileSize === 0) return { lines: [], nextByteOffset: 0, fileSize: 0 };

  let offset = Math.max(0, Number(startByteOffset) || 0);
  if (offset > fileSize) offset = 0; // truncated/replaced file
  if (offset === fileSize) return { lines: [], nextByteOffset: offset, fileSize };

  // If huge jump (e.g. backfill of massive Codex session), read the tail 2 MB
  if (fileSize - offset > MAX_READ_CHUNK_BYTES) {
    offset = fileSize - MAX_READ_CHUNK_BYTES;
  }

  const len = fileSize - offset;
  const fd = fs.openSync(transcriptPath, "r");
  let buf;
  try {
    buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, offset);
    buf = buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }

  // Only consume up to the last complete newline so partial writes aren't corrupted
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl === -1) {
    return { lines: [], nextByteOffset: offset, fileSize };
  }

  const completeSlice = buf.subarray(0, lastNl + 1);
  const nextByteOffset = offset + completeSlice.length;

  // If we started mid-file from a tail-jump, drop the first partial line
  let text = completeSlice.toString("utf8");
  if (offset > 0 && startByteOffset !== offset) {
    const firstNl = text.indexOf("\n");
    if (firstNl !== -1) text = text.slice(firstNl + 1);
  }

  const lines = text.split(/\r?\n/).filter((l) => l.length > 2);
  return { lines, nextByteOffset, fileSize };
}

function tryUnwrapJsonString(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function detectFormat(lines, hintAgent = "") {
  for (const line of lines.slice(0, 12)) {
    if (line.length > MAX_LINE_PARSE_BYTES) continue;
    if (line.includes('"step_index"') && line.includes('"PLANNER_RESPONSE"') || line.includes('"USER_INPUT"')) {
      return "antigravity";
    }
    if (line.includes('"session_meta"') || line.includes('"response_item"') || line.includes('"turn_context"')) {
      return "codex";
    }
    if (line.includes('"parentUuid"') || line.includes('"permission-mode"') || line.includes('"file-history-snapshot"')) {
      return "claude";
    }
  }
  if (hintAgent === "antigravity" || hintAgent === "claude" || hintAgent === "codex") {
    return hintAgent;
  }
  return "generic";
}

function isTempOrScratchPath(p) {
  if (!p) return true;
  const low = p.replace(/\\/g, "/").toLowerCase();
  return (
    low.includes("/.gemini/antigravity/brain/") ||
    low.includes("/.system_generated/") ||
    low.includes("/appdata/local/temp/") ||
    low.includes("/.codex/.tmp/") ||
    low.includes("/scratch/") ||
    /(?:^|\/)(?:tmp|temp|\.tmp)\//.test(low) ||
    low.endsWith(".bak")
  );
}

const REAL_ERROR_LINE_RX =
  /\b(SyntaxError|TypeError|ReferenceError|ValueError|ImportError|ModuleNotFoundError|AssertionError|AttributeError|KeyError|FileNotFoundError|PermissionError|TimeoutError|OperationalError|RuntimeError|ConnectionError|HTTPError|SQLITE_\w+|ERR_[A-Z0-9_]+|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPERM|ENOENT|EACCES|HTTP\s+[45]\d\d|status(?:_code)?[\s:=]+[45]\d\d|fatal:|error:|exception:|FAILED\s|Cannot find module|Cannot read propert|is not defined|is not a function|is not recognized|n[aã]o [eé] reconhecido|no such column|no such table|UNIQUE constraint failed|FOREIGN KEY constraint failed)\b/i;

const TOOL_EDIT_NOISE_RX =
  /(Failed \(retry all intended edits|No edits were applied|Atomic edit aborted|target text not found|hunk failed)/i;

export function extractDiagnosticError(rawText) {
  if (!rawText || typeof rawText !== "string") return "";
  if (TOOL_EDIT_NOISE_RX.test(rawText)) return "";
  const stripped = rawText
    .replace(/\r\n/g, "\n")
    .replace(/^Command exited with code \d+\.?\s*/i, "")
    .replace(/^Command output:\s*/i, "")
    .trim();
  if (!stripped) return "";

  const lines = stripped
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 10 && !/^={3,}|^-{3,}|^\s*at\s+/.test(l) && !TOOL_EDIT_NOISE_RX.test(l));

  // Prefer the last concrete exception line (e.g. final line of Python/Node stack trace)
  let best = "";
  for (const line of lines) {
    if (REAL_ERROR_LINE_RX.test(line)) {
      best = line;
    }
  }
  if (!best) return "";
  return cleanText(best.replace(/\s+/g, " "), 220);
}

function extractRawFilesFromTool(toolName, args) {
  const files = [];
  if (!args || typeof args !== "object") return files;
  const name = String(toolName || "").toLowerCase();

  const pathKeys = ["Path", "path", "file_path", "TargetFile", "target_file", "AbsolutePath", "ScriptPath"];
  for (const k of pathKeys) {
    if (args[k]) {
      const unwrapped = tryUnwrapJsonString(args[k]);
      if (typeof unwrapped === "string" && unwrapped.length > 1 && !isTempOrScratchPath(unwrapped)) {
        files.push(normalizeFsPath(unwrapped));
      }
    }
  }

  if (args.edits) {
    const edits = tryUnwrapJsonString(args.edits);
    if (Array.isArray(edits)) {
      for (const e of edits) {
        if (e?.path && !isTempOrScratchPath(e.path)) {
          files.push(normalizeFsPath(e.path));
        }
      }
    }
  }

  if (name.includes("patch") && typeof args.input === "string") {
    const rx = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm;
    let m;
    while ((m = rx.exec(args.input))) {
      const candidate = m[1].trim();
      if (!isTempOrScratchPath(candidate)) {
        files.push(normalizeFsPath(candidate));
      }
    }
  }

  return files.filter(Boolean);
}

function extractFilesFromTool(toolName, args, projectRoot) {
  return extractRawFilesFromTool(toolName, args)
    .map((f) => normalizeRelativeFile(f, projectRoot))
    .filter(Boolean);
}

function isWriteTool(toolName) {
  const n = String(toolName || "").toLowerCase();
  return (
    n.includes("edit") ||
    n.includes("write") ||
    n.includes("patch") ||
    n.includes("create") ||
    n.includes("apply_edits") ||
    n === "notebookedit"
  );
}

function isCommandTool(toolName) {
  const n = String(toolName || "").toLowerCase();
  return (
    n === "run_command" ||
    n === "bash" ||
    n.includes("run_checks") ||
    n.includes("shell") ||
    n.includes("exec_command")
  );
}

export function parseTranscriptLines(lines, { agent = "", projectRoot = "" } = {}) {
  const format = detectFormat(lines, agent);
  const events = {
    format,
    detectedCwd: "",
    isGuardianOrInternal: false,
    userMessages: [],
    assistantMessages: [],
    filesModified: [],
    rawFilesModified: [],
    filesRead: [],
    commands: [],
    errors: [],
    lastTimestamp: 0,
  };

  const addUnique = (arr, val, cap = 40) => {
    if (!val || arr.includes(val) || arr.length >= cap) return;
    arr.push(val);
  };

  for (const rawLine of lines) {
    // Skip gigantic snapshot / encrypted compaction blobs quickly
    if (rawLine.length > MAX_LINE_PARSE_BYTES) {
      if (rawLine.includes('"guardian_review"')) events.isGuardianOrInternal = true;
      continue;
    }
    // Fast pre-skip noisy record types
    if (
      rawLine.includes('"type":"api-request-shape"') ||
      rawLine.includes('"type":"file-history-snapshot"') ||
      rawLine.includes('"type":"token_count"') ||
      rawLine.includes('"type":"compacted"') ||
      rawLine.includes('"type":"reasoning"')
    ) {
      continue;
    }

    let obj;
    try {
      obj = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;

    const tsStr = obj.created_at || obj.timestamp;
    if (tsStr) {
      const ts = Date.parse(tsStr);
      if (Number.isFinite(ts) && ts > events.lastTimestamp) events.lastTimestamp = ts;
    }

    // ─── FORMAT 1: ANTIGRAVITY ───
    if (format === "antigravity" || obj.type === "USER_INPUT" || obj.type === "PLANNER_RESPONSE") {
      // Detect internal subagent worker transcripts and skip harvesting them
      if (
        obj.type === "PLANNER_RESPONSE" &&
        typeof obj.content === "string" &&
        /(relat[oó]rio entregue ao agente pai|enviad[oa] ao (?:caller|agente (?:pai|principal))|sent to parent agent|via `send_message`)/i.test(obj.content)
      ) {
        events.isGuardianOrInternal = true;
        return events;
      }
      if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
        const cleaned = cleanText(obj.content, 1200);
        if (cleaned.length >= 3) events.userMessages.push(cleaned);
      } else if (obj.type === "PLANNER_RESPONSE") {
        if (typeof obj.content === "string" && obj.content.trim()) {
          const cleaned = cleanText(obj.content, 2400);
          if (cleaned.length >= 10) events.assistantMessages.push(cleaned);
        }
        if (Array.isArray(obj.tool_calls)) {
          for (const tc of obj.tool_calls) {
            const tname = tc?.name || "";
            if (tname === "send_message" && events.userMessages.length === 0) {
              events.isGuardianOrInternal = true;
              return events;
            }
            const targs = tc?.args || {};
            const rawFiles = extractRawFilesFromTool(tname, targs);
            for (const rf of rawFiles) {
              const rel = normalizeRelativeFile(rf, projectRoot);
              if (isWriteTool(tname)) {
                addUnique(events.filesModified, rel);
                addUnique(events.rawFilesModified, rf);
              } else {
                addUnique(events.filesRead, rel, 20);
              }
            }
            if (isCommandTool(tname)) {
              const cmd = tryUnwrapJsonString(targs.CommandLine || targs.command || targs.commands);
              if (typeof cmd === "string" && cmd.trim()) {
                addUnique(events.commands, cleanText(cmd, 180), 20);
              }
            }
          }
        }
      } else if (obj.type === "GENERIC") {
        if (obj.status === "ERROR" && obj.error) {
          const diag = extractDiagnosticError(String(obj.error));
          if (diag) addUnique(events.errors, diag, 15);
        } else if (typeof obj.content === "string" && /Command exited with code [1-9]/i.test(obj.content)) {
          const diag = extractDiagnosticError(obj.content.slice(0, 2500));
          if (diag) addUnique(events.errors, diag, 15);
        }
      }
      continue;
    }

    // ─── FORMAT 2: CLAUDE CODE ───
    if (format === "claude" || obj.type === "user" || obj.type === "assistant") {
      if (obj.cwd && !events.detectedCwd) events.detectedCwd = normalizeFsPath(obj.cwd);
      if (obj.isMeta || obj.type === "attachment") continue;

      if (obj.type === "user" && obj.message) {
        const c = obj.message.content;
        if (typeof c === "string") {
          const stripped = stripInjectedWrappers(c);
          if (stripped.length >= 3 && !/^\/\w+/.test(stripped)) {
            events.userMessages.push(cleanText(stripped, 1200));
          }
        } else if (Array.isArray(c)) {
          for (const blk of c) {
            if (blk?.type === "text" && typeof blk.text === "string") {
              const stripped = stripInjectedWrappers(blk.text);
              if (stripped.length >= 3) events.userMessages.push(cleanText(stripped, 1200));
            } else if (blk?.type === "tool_result" && blk.is_error && blk.content) {
              const errTxt =
                typeof blk.content === "string"
                  ? blk.content
                  : JSON.stringify(blk.content).slice(0, 2000);
              const diag = extractDiagnosticError(errTxt);
              if (diag) addUnique(events.errors, diag, 15);
            }
          }
        }
      } else if (obj.type === "assistant" && obj.message && Array.isArray(obj.message.content)) {
        const textParts = [];
        for (const blk of obj.message.content) {
          if (blk?.type === "text" && typeof blk.text === "string") {
            textParts.push(blk.text);
          } else if (blk?.type === "tool_use") {
            const tname = blk.name || "";
            const tinput = blk.input || {};
            const rawFiles = extractRawFilesFromTool(tname, tinput);
            for (const rf of rawFiles) {
              const rel = normalizeRelativeFile(rf, projectRoot);
              if (isWriteTool(tname)) {
                addUnique(events.filesModified, rel);
                addUnique(events.rawFilesModified, rf);
              } else {
                addUnique(events.filesRead, rel, 20);
              }
            }
            if (isCommandTool(tname) && typeof tinput.command === "string") {
              addUnique(events.commands, cleanText(tinput.command, 180), 20);
            }
          }
        }
        const joined = cleanText(textParts.join("\n"), 2400);
        if (joined.length >= 10) events.assistantMessages.push(joined);
      }
      continue;
    }

    // ─── FORMAT 3: OPENAI CODEX ROLLOUT ───
    if (format === "codex" || obj.type === "session_meta" || obj.type === "response_item" || obj.type === "event_msg" || obj.type === "turn_context") {
      const payload = obj.payload || {};
      if (obj.type === "session_meta") {
        if (payload.thread_source === "guardian_review" || payload.source?.subagent?.other === "guardian") {
          events.isGuardianOrInternal = true;
          return events;
        }
        if (payload.cwd && !events.detectedCwd) events.detectedCwd = normalizeFsPath(payload.cwd);
      } else if (obj.type === "turn_context") {
        if (payload.cwd && !events.detectedCwd) events.detectedCwd = normalizeFsPath(payload.cwd);
      } else if (obj.type === "response_item") {
        if (payload.type === "message") {
          const texts = Array.isArray(payload.content)
            ? payload.content
                .filter((x) => x?.type === "input_text" || x?.type === "output_text" || x?.type === "text")
                .map((x) => x.text || "")
            : typeof payload.content === "string"
              ? [payload.content]
              : [];
          const joined = stripInjectedWrappers(texts.join("\n"));
          if (payload.role === "user") {
            // Skip Codex boilerplate instructions / AGENTS.md injection messages
            if (
              joined.length >= 3 &&
              !joined.startsWith("# AGENTS.md instructions") &&
              !joined.startsWith("<INSTRUCTIONS>")
            ) {
              events.userMessages.push(cleanText(joined, 1200));
            }
          } else if (payload.role === "assistant") {
            const cleaned = cleanText(joined, 2400);
            if (cleaned.length >= 10) events.assistantMessages.push(cleaned);
          }
        } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
          const tname = payload.name || "";
          let targs = payload.arguments ?? payload.input ?? {};
          if (typeof targs === "string") {
            const parsed = tryUnwrapJsonString(targs);
            targs = typeof parsed === "object" && parsed !== null ? parsed : { input: targs };
          }
          const rawFiles = extractRawFilesFromTool(tname, targs);
          for (const rf of rawFiles) {
            const rel = normalizeRelativeFile(rf, projectRoot);
            if (isWriteTool(tname)) {
              addUnique(events.filesModified, rel);
              addUnique(events.rawFilesModified, rf);
            } else {
              addUnique(events.filesRead, rel, 20);
            }
          }
          if (isCommandTool(tname)) {
            const cmd = targs.cmd || targs.command || (Array.isArray(targs.command) ? targs.command.join(" ") : "");
            if (typeof cmd === "string" && cmd.trim()) {
              addUnique(events.commands, cleanText(cmd, 180), 20);
            }
          }
        } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
          const outStr = typeof payload.output === "string" ? payload.output : "";
          if (/exit code:\s*[1-9]|command exited with|error:|exception:|traceback/i.test(outStr)) {
            const diag = extractDiagnosticError(outStr.slice(0, 2500));
            if (diag) addUnique(events.errors, diag, 15);
          }
        }
      } else if (obj.type === "event_msg" && payload.type === "task_complete") {
        if (typeof payload.last_agent_message === "string" && payload.last_agent_message.trim()) {
          const cleaned = cleanText(payload.last_agent_message, 2400);
          if (cleaned.length >= 10 && !events.assistantMessages.includes(cleaned)) {
            events.assistantMessages.push(cleaned);
          }
        }
      }
    }
  }

  return events;
}
