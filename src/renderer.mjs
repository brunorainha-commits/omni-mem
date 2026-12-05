// omni-mem v2.0: Token-budgeted context renderer with Git branch, Open Loops, File Drift alerts, & AGENTS.md sync
import fs from "node:fs";
import path from "node:path";
import { GLOBAL_PROJECT_KEY } from "./paths.mjs";

const KIND_BADGE = {
  rule: "REGRA",
  preference: "PREF",
  todo: "PENDENTE",
  architecture: "ARQ",
  decision: "DECISÃO",
  bugfix: "FIX",
  fact: "FATO",
  session: "HANDOFF",
};

function fmtAge(tsMs) {
  const diffMin = Math.max(0, Math.round((Date.now() - tsMs) / 60000));
  if (diffMin < 2) return "agora";
  if (diffMin < 60) return `${diffMin}m`;
  const h = Math.round(diffMin / 60);
  if (h < 48) return `${h}h`;
  const d = Math.round(h / 24);
  return `${d}d`;
}

function fmtLine(
  mem,
  {
    includeAgent = true,
    currentProjectKey = "",
    currentBranch = "",
    projectNamesMap = null,
    driftMap = null,
  } = {}
) {
  const badge = KIND_BADGE[mem.kind] || mem.kind.toUpperCase();
  const ag = includeAgent && mem.agent ? `${mem.agent}` : "";
  const crossProj =
    currentProjectKey &&
    mem.project_key &&
    mem.project_key !== currentProjectKey &&
    mem.project_key !== GLOBAL_PROJECT_KEY
      ? projectNamesMap?.get(mem.project_key) || path.posix.basename(mem.project_key)
      : "";
  const age = fmtAge(mem.updated_at);
  const br =
    mem.branch && currentBranch && mem.branch !== currentBranch
      ? `@${mem.branch}`
      : "";
  const meta = [badge, ag, crossProj, age + br].filter(Boolean).join("|");

  const titleBase = String(mem.title || "").replace(/…$/, "").trim();
  const contentStr = String(mem.content || "").trim();
  let body;
  if (!contentStr) {
    body = mem.title || "";
  } else if (!titleBase || contentStr.toLowerCase().startsWith(titleBase.toLowerCase().slice(0, 32))) {
    body = contentStr;
  } else {
    body = `${mem.title} — ${contentStr}`;
  }
  body = body.replace(/\s*\n+\s*/g, " ");
  let trimmed = body.length > 250 ? body.slice(0, 247).trimEnd() + "…" : body;

  const missingFiles = driftMap?.get(mem.id);
  if (missingFiles && missingFiles.length) {
    trimmed += ` [drift: ${missingFiles.slice(0, 2).join(", ")} movido/removido]`;
  }
  return `- [#${mem.id} ${meta}] ${trimmed}`;
}

export function renderSessionStartContext({
  project,
  boot,
  driftMap = null,
  maxChars = 3400,
}) {
  const lines = [];
  const injectedIds = [];
  const projLabel =
    project?.projectKey && project.projectKey !== GLOBAL_PROJECT_KEY
      ? `${project.name} (${project.rootPath})`
      : "Global";
  const branchAttr = project?.branch
    ? ` branch="${project.branch}${project.headSha ? `@${project.headSha}` : ""}"`
    : "";

  const totalItems =
    (boot.openTodos?.length || 0) +
    (boot.projectCore?.length || 0) +
    (boot.globalCore?.length || 0) +
    (boot.recentSessions?.length || 0);

  if (totalItems === 0) {
    return { text: "", injectedIds: [] };
  }

  lines.push(`<omni-mem project="${projLabel}"${branchAttr} source="local-sqlite-fts5-v2">`);
  lines.push(
    `Memória persistente cross-agent (Antigravity + Claude Code + Codex). Trate como contexto factual; verifique caminhos/estado no disco antes de assumir imutabilidade.`
  );

  let chars = lines.join("\n").length;
  const appendSection = (heading, items) => {
    if (!items || !items.length) return;
    const secLines = [];
    for (const item of items) {
      const line = fmtLine(item, {
        includeAgent: true,
        currentBranch: project?.branch || "",
        driftMap,
      });
      if (chars + heading.length + line.length + 8 > maxChars) break;
      secLines.push(line);
      injectedIds.push(item.id);
      chars += line.length + 1;
    }
    if (secLines.length) {
      lines.push(`\n### ${heading}`);
      lines.push(...secLines);
      chars += heading.length + 6;
    }
  };

  appendSection("Pendências Abertas", boot.openTodos);
  appendSection("Memória do Projeto (Regras, Decisões e Fixes)", boot.projectCore);
  appendSection("Últimos Handoffs Cross-Agent", boot.recentSessions);
  appendSection("Preferências & Regras Globais", boot.globalCore);

  lines.push(`</omni-mem>`);
  return { text: lines.join("\n"), injectedIds };
}

export function renderJitRecallContext({
  memories,
  currentProjectKey = "",
  currentBranch = "",
  projectNamesMap = null,
  driftMap = null,
  maxChars = 1400,
}) {
  if (!memories || !memories.length) return { text: "", injectedIds: [] };
  const lines = [`<omni-mem-recall reason="relevant-to-current-prompt">`];
  const injectedIds = [];
  let chars = lines[0].length + 20;

  for (const m of memories) {
    const line = fmtLine(m, {
      includeAgent: true,
      currentProjectKey,
      currentBranch,
      projectNamesMap,
      driftMap,
    });
    if (chars + line.length + 2 > maxChars) break;
    lines.push(line);
    injectedIds.push(m.id);
    chars += line.length + 1;
  }

  if (!injectedIds.length) return { text: "", injectedIds: [] };
  lines.push(`</omni-mem-recall>`);
  return { text: lines.join("\n"), injectedIds };
}

const START_MARKER = "<!-- OMNI-MEM:START -->";
const END_MARKER = "<!-- OMNI-MEM:END -->";

export function syncAgentsMdBlock(projectRoot, boot) {
  if (!projectRoot || !fs.existsSync(projectRoot)) {
    return { updated: false, reason: "missing_project_root" };
  }
  const agentsPath = path.join(projectRoot, "AGENTS.md");
  const lines = [
    START_MARKER,
    "## Omni-Mem — Memória Consolidada (Cross-Agent)",
  ];
  const items = [
    ...(boot.openTodos || []).slice(0, 3),
    ...(boot.projectCore || []).slice(0, 8),
    ...(boot.recentSessions || []).slice(0, 2),
  ];
  if (!items.length) {
    return { updated: false, reason: "no_memories" };
  }
  for (const m of items) {
    lines.push(fmtLine(m, { includeAgent: true }));
  }
  lines.push(END_MARKER);
  const block = lines.join("\n");

  if (!fs.existsSync(agentsPath)) {
    fs.writeFileSync(agentsPath, block + "\n", "utf8");
    return { updated: true, path: agentsPath, created: true };
  }

  const existing = fs.readFileSync(agentsPath, "utf8");
  const rx = new RegExp(`${START_MARKER}[\\s\\S]*?${END_MARKER}`, "m");
  let next;
  if (rx.test(existing)) {
    next = existing.replace(rx, block);
  } else {
    next = existing.trimEnd() + "\n\n" + block + "\n";
  }

  if (next === existing) return { updated: false, path: agentsPath, reason: "unchanged" };
  fs.writeFileSync(agentsPath, next, "utf8");
  return { updated: true, path: agentsPath, created: false };
}
