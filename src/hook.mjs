#!/usr/bin/env node
// omni-mem v2.1: Unified autonomous lifecycle hook router for Antigravity, Claude Code, and OpenAI Codex
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateDashboard } from "./dashboard.mjs";
import {
  closeDb,
  findMentionedProjects,
  getBootContext,
  getMemoryDriftMap,
  getProjectNamesMap,
  getSessionState,
  inferProjectFromFiles,
  maybeAutoGc,
  openDb,
  searchMemories,
  upsertProject,
  upsertSessionState,
} from "./db.mjs";
import { extractInlineUserMemories, harvestEventsIntoDb } from "./extractor.mjs";
import { parseTranscriptLines, readTranscriptDelta } from "./parsers.mjs";
import { loadConfig, logError, normalizeRelativeFile, resolveProject } from "./paths.mjs";
import { stripInjectedWrappers } from "./redact.mjs";
import {
  renderJitRecallContext,
  renderSessionStartContext,
  syncAgentsMdBlock,
} from "./renderer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseCliArgs(argv) {
  const out = { agent: "", event: "" };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--agent" && argv[i + 1]) out.agent = argv[++i].toLowerCase();
    else if (argv[i] === "--event" && argv[i + 1]) out.event = argv[++i];
  }
  return out;
}

function readStdinUtf8() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    const chunks = [];
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(finish, 1500);
    process.stdin.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      finish();
    });
  });
}

function detectAgent(cliAgent, payload) {
  if (cliAgent === "antigravity" || cliAgent === "claude" || cliAgent === "codex") {
    return cliAgent;
  }
  if (payload?.conversationId || payload?.workspacePaths || payload?.hookEventName) {
    return "antigravity";
  }
  if (payload?.turn_id !== undefined || String(payload?.transcript_path || "").includes(".codex")) {
    return "codex";
  }
  return "claude";
}

function detectEvent(cliEvent, payload) {
  const raw = cliEvent || payload?.hookEventName || payload?.hook_event_name || "";
  return String(raw).trim();
}

function emitResponse(agent, event, text) {
  if (agent === "antigravity") {
    if (event === "Stop") {
      process.stdout.write(JSON.stringify({ decision: "allow" }));
      return;
    }
    if (!text) {
      process.stdout.write("{}");
      return;
    }
    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: text,
            },
          },
        ],
      })
    );
    return;
  }

  if (event === "Stop" || event === "PreCompact" || event === "PostCompact") {
    process.stdout.write("{}");
    return;
  }
  if (!text) {
    process.stdout.write("{}");
    return;
  }
  process.stdout.write(
    JSON.stringify({
      continue: true,
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: text,
      },
    })
  );
}

function hashText(s) {
  return crypto.createHash("sha1").update(String(s || "")).digest("hex").slice(0, 16);
}

function extractPromptText(payload) {
  const raw = payload?.prompt ?? payload?.lastUserInput ?? payload?.user_prompt ?? "";
  return stripInjectedWrappers(String(raw || "")).trim();
}

function triggerDetachedDistiller(projectKey) {
  try {
    const script = path.join(__dirname, "distiller.mjs");
    const child = spawn(
      process.execPath,
      ["--no-warnings", script, "--project", projectKey],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: process.env,
      }
    );
    child.unref();
  } catch (err) {
    logError("hook:spawn_distiller", err);
  }
}

async function main() {
  const cli = parseCliArgs(process.argv);
  const rawStdin = await readStdinUtf8();
  let payload = {};
  if (rawStdin.trim()) {
    try {
      payload = JSON.parse(rawStdin);
    } catch {
      payload = {};
    }
  }

  const agent = detectAgent(cli.agent, payload);
  const event = detectEvent(cli.event, payload);
  const sessionId = String(
    payload?.conversationId || payload?.session_id || payload?.sessionId || ""
  ).trim();
  const transcriptPath = String(
    payload?.transcriptPath || payload?.transcript_path || ""
  ).trim();
  const cwdSource =
    (Array.isArray(payload?.workspacePaths) && payload.workspacePaths.length
      ? payload.workspacePaths
      : null) ||
    payload?.cwd ||
    process.cwd();

  const project = resolveProject(cwdSource);
  const cfg = loadConfig();
  const db = openDb();

  try {
    // ─── 1. SESSION START: Autonomous Boot Context + Open Loops + File Drift ───
    if (event === "SessionStart") {
      upsertProject(db, project, agent);
      const boot = getBootContext(db, project.projectKey, cfg, {
        branch: project.branch,
        projectRoot: project.rootPath,
      });
      const allIds = [
        ...(boot.openTodos || []),
        ...(boot.projectCore || []),
        ...(boot.recentSessions || []),
      ].map((m) => m.id);
      const driftMap = getMemoryDriftMap(db, allIds, project.rootPath);

      const { text, injectedIds } = renderSessionStartContext({
        project,
        boot,
        driftMap,
        maxChars: cfg.sessionStartMaxChars,
      });

      if (sessionId) {
        const prev = getSessionState(db, sessionId);
        // Avoid writing ghost session rows for transient Codex subagents that have no transcriptPath
        if (transcriptPath || prev || agent === "antigravity") {
          const mergedIds = Array.from(
            new Set([...(prev?.injectedIds || []), ...injectedIds])
          );
          upsertSessionState(db, {
            sessionId,
            agent,
            projectKey: project.projectKey,
            transcriptPath,
            injectedIds: mergedIds,
          });
        }
      }

      emitResponse(agent, event, text);
      return;
    }

    // ─── 2. PRE-INVOCATION / USER PROMPT SUBMIT: Hybrid Lexical + Typo + Cross-Project JIT Recall ───
    if (event === "PreInvocation" || event === "UserPromptSubmit") {
      const prompt = extractPromptText(payload);
      if (!prompt || prompt.length < 4) {
        emitResponse(agent, event, "");
        return;
      }

      const pHash = hashText(prompt);
      const prev = sessionId ? getSessionState(db, sessionId) : null;

      if (prev && prev.last_prompt_hash === pHash) {
        emitResponse(agent, event, "");
        return;
      }

      const inlineSaved = extractInlineUserMemories(db, {
        prompt,
        projectKey: project.projectKey,
        branch: project.branch,
        agent,
        sessionId,
      });

      const alreadyInjected = new Set([
        ...(prev?.injectedIds || []),
        ...inlineSaved.map((x) => x.id).filter(Boolean),
      ]);

      let recallText = "";
      let newlyInjected = [];
      if (prompt.length >= 16) {
        const extraProjectKeys = findMentionedProjects(db, prompt, project.projectKey);
        const hits = searchMemories(db, {
          query: prompt,
          projectKey: project.projectKey,
          extraProjectKeys,
          branch: project.branch,
          limit: cfg.maxJitRecallMemories,
          includeGlobal: true,
          excludeIds: Array.from(alreadyInjected),
          minScore: cfg.jitMinScore,
          strictLexical: true,
          touch: true,
        });
        if (hits.length) {
          const driftMap = getMemoryDriftMap(
            db,
            hits.map((h) => h.id),
            project.rootPath
          );
          const rendered = renderJitRecallContext({
            memories: hits,
            currentProjectKey: project.projectKey,
            currentBranch: project.branch,
            projectNamesMap: extraProjectKeys.length ? getProjectNamesMap(db) : null,
            driftMap,
            maxChars: cfg.jitRecallMaxChars,
          });
          recallText = rendered.text;
          newlyInjected = rendered.injectedIds;
        }
      }

      if (
        sessionId &&
        (transcriptPath || prev || agent === "antigravity" || newlyInjected.length > 0)
      ) {
        upsertSessionState(db, {
          sessionId,
          agent,
          projectKey: project.projectKey,
          transcriptPath,
          lastPromptHash: pHash,
          injectedIds: Array.from(new Set([...alreadyInjected, ...newlyInjected])),
          turnCount: (prev?.turn_count || 0) + 1,
        });
      }

      emitResponse(agent, event, recallText);
      return;
    }

    // ─── 3. STOP / PRE-COMPACT: Incremental Harvest + Auto-GC + Optional Distiller ───
    if (event === "Stop" || event === "PreCompact" || event === "PostCompact") {
      if (payload?.continuationActive === true || payload?.stop_hook_active === true) {
        emitResponse(agent, event, "");
        return;
      }

      const prev = sessionId ? getSessionState(db, sessionId) : null;
      const effectiveTranscript = transcriptPath || prev?.transcript_path || "";
      const startOffset = prev?.byte_offset || 0;
      let harvestedProjectKey = project.projectKey;
      let savedInTurn = 0;

      if (effectiveTranscript) {
        const { lines, nextByteOffset } = readTranscriptDelta(
          effectiveTranscript,
          startOffset
        );
        if (lines.length > 0) {
          const events = parseTranscriptLines(lines, {
            agent,
            projectRoot: project.rootPath,
          });

          // Skip internal subagent/guardian sessions completely (do NOT even write a ghost cursor!)
          if (events.isGuardianOrInternal) {
            emitResponse(agent, event, "");
            return;
          }

          const baseProject =
            events.detectedCwd && project.projectKey === "__global__"
              ? resolveProject(events.detectedCwd)
              : project;
          // Auto-route to the true project if modified files belong to another registered repo
          const effectiveProject =
            inferProjectFromFiles(db, events.rawFilesModified, baseProject) || baseProject;
          if (
            effectiveProject.projectKey !== project.projectKey &&
            effectiveProject.rootPath &&
            Array.isArray(events.rawFilesModified) &&
            events.rawFilesModified.length
          ) {
            events.filesModified = Array.from(
              new Set(
                events.rawFilesModified
                  .map((rf) => normalizeRelativeFile(rf, effectiveProject.rootPath))
                  .filter(Boolean)
              )
            );
          }
          harvestedProjectKey = effectiveProject.projectKey;

          const harvested = harvestEventsIntoDb(db, {
            events,
            project: effectiveProject,
            agent,
            sessionId: sessionId || hashText(effectiveTranscript),
            priorState: prev,
          });
          savedInTurn = harvested.saved;

          if (sessionId) {
            upsertSessionState(db, {
              sessionId,
              agent,
              projectKey: effectiveProject.projectKey,
              transcriptPath: effectiveTranscript,
              byteOffset: nextByteOffset,
              goal: harvested.mergedState?.goal ?? prev?.goal ?? "",
              summary: harvested.mergedState?.summary ?? prev?.summary ?? "",
              filesTouched: harvested.mergedState?.filesTouched ?? prev?.filesTouched ?? [],
              commands: harvested.mergedState?.commands ?? prev?.commands ?? [],
              errorsSeen: harvested.mergedState?.errorsSeen ?? prev?.errorsSeen ?? [],
            });
          }

          if (
            cfg.autoSyncAgentsMd &&
            effectiveProject.rootPath &&
            (harvested.saved > 0 || harvested.sessionUpdated)
          ) {
            const boot = getBootContext(db, effectiveProject.projectKey, cfg, {
              branch: effectiveProject.branch,
            });
            syncAgentsMdBlock(effectiveProject.rootPath, boot);
          }
        }
      } else if (payload?.last_assistant_message) {
        const events = {
          format: agent,
          detectedCwd: project.rootPath,
          isGuardianOrInternal: false,
          userMessages: [],
          assistantMessages: [String(payload.last_assistant_message)],
          filesModified: [],
          filesRead: [],
          commands: [],
          errors: [],
          lastTimestamp: Date.now(),
        };
        const harvested = harvestEventsIntoDb(db, {
          events,
          project,
          agent,
          sessionId: sessionId || `turn-${Date.now()}`,
          priorState: prev,
        });
        savedInTurn = harvested.saved;
      }

      try {
        const gcRes = maybeAutoGc(db);
        if (gcRes) {
          try {
            generateDashboard(db);
          } catch (dashErr) {
            logError("hook:auto_dashboard", dashErr);
          }
        }
      } catch (gcErr) {
        logError("hook:auto_gc", gcErr);
      }

      if (cfg.distiller?.enabled && savedInTurn > 0 && harvestedProjectKey) {
        triggerDetachedDistiller(harvestedProjectKey);
      }

      emitResponse(agent, event, "");
      return;
    }

    emitResponse(agent, event, "");
  } catch (err) {
    logError(`hook:${agent}:${event}`, err);
    emitResponse(agent, event, "");
  } finally {
    closeDb();
  }
}

main().catch((err) => {
  logError("hook:fatal", err);
  try {
    process.stdout.write("{}");
  } catch {
    // ignore
  }
  process.exit(0);
});
