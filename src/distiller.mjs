#!/usr/bin/env node
// omni-mem v2.0: Optional detached background LLM distiller (OpenAI-compatible / Ollama / Anthropic-compatible)
// Disabled by default (config.json -> distiller.enabled = true). Zero OAuth, zero daemon, zero hook latency.
import { closeDb, getMeta, openDb, saveMemory, setMeta } from "./db.mjs";
import { loadConfig, logError } from "./paths.mjs";

function parseArgs(argv) {
  const out = { projectKey: "", force: false };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--project" && argv[i + 1]) out.projectKey = argv[++i];
    else if (argv[i] === "--force") out.force = true;
  }
  return out;
}

function resolveApiKey(dcfg) {
  if (dcfg.apiKey && String(dcfg.apiKey).trim()) return String(dcfg.apiKey).trim();
  if (dcfg.apiKeyEnv && process.env[dcfg.apiKeyEnv]) return String(process.env[dcfg.apiKeyEnv]).trim();
  return "";
}

async function callDistillerLlm(dcfg, projectKey, rows) {
  const apiKey = resolveApiKey(dcfg);
  const baseUrl = String(dcfg.baseUrl || "").replace(/\/+$/, "");
  if (!baseUrl || !dcfg.model) {
    throw new Error("distiller.baseUrl and distiller.model are required when enabled");
  }

  const inputList = rows
    .map((r) => `- [#${r.id} ${r.kind}|${r.agent}] ${r.title}: ${r.content}`)
    .join("\n");

  const systemPrompt =
    "You condense raw software engineering memory entries into at most 4 ultra-concise, durable atomic facts in Brazilian Portuguese (preserving code/file/command names in English). Output ONLY valid JSON: {\"cards\":[{\"kind\":\"architecture|decision|bugfix|fact\",\"title\":\"<=90 chars\",\"content\":\"<=320 chars\",\"tags\":[\"file.py\"],\"replaces\":[12,15]}]}. Never invent facts or include secrets.";
  const userPrompt = `Project: ${projectKey}\nRaw entries to synthesize/deduplicate:\n${inputList}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), dcfg.timeoutMs || 25000);

  try {
    if (dcfg.provider === "anthropic") {
      const url = baseUrl.endsWith("/v1/messages") ? baseUrl : `${baseUrl}/v1/messages`;
      const headers = {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      };
      if (apiKey) {
        headers["x-api-key"] = apiKey;
        headers["Authorization"] = `Bearer ${apiKey}`;
      }
      const res = await fetch(url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: dcfg.model,
          max_tokens: 900,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        }),
      });
      if (!res.ok) throw new Error(`Anthropic distiller HTTP ${res.status}`);
      const data = await res.json();
      const txt = Array.isArray(data?.content)
        ? data.content.map((b) => b?.text || "").join("\n")
        : "";
      return parseCardsJson(txt);
    }

    // Default: OpenAI-compatible (works with Ollama /v1, OpenAI, OpenRouter, Groq, LiteLLM)
    const url = baseUrl.endsWith("/chat/completions")
      ? baseUrl
      : `${baseUrl}/chat/completions`;
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    const res = await fetch(url, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: dcfg.model,
        temperature: 0.1,
        max_tokens: 900,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(`OpenAI distiller HTTP ${res.status}`);
    const data = await res.json();
    const txt = data?.choices?.[0]?.message?.content || "";
    return parseCardsJson(txt);
  } finally {
    clearTimeout(timer);
  }
}

function parseCardsJson(rawText) {
  const cleaned = String(rawText || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) return [];
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  return Array.isArray(parsed?.cards) ? parsed.cards.slice(0, 4) : [];
}

export async function distillProject(projectKey, { force = false } = {}) {
  const cfg = loadConfig();
  const dcfg = cfg.distiller || {};
  if (!dcfg.enabled) {
    return { status: "disabled", reason: "Set distiller.enabled=true in ~/.omni-mem/config.json" };
  }

  const db = openDb();
  try {
    const now = Date.now();
    const metaKey = `distill_last_${projectKey || "all"}`;
    const lastRun = Number(getMeta(db, metaKey, "0"));
    const cooldownMs = (dcfg.cooldownMinutes || 60) * 60000;
    if (!force && now - lastRun < cooldownMs) {
      return { status: "cooldown", nextEligibleAt: new Date(lastRun + cooldownMs).toISOString() };
    }

    const rows = db
      .prepare(`
        SELECT id, kind, title, content, tags, agent, branch
        FROM memories
        WHERE project_key = ? AND status = 'active' AND pinned = 0
          AND kind IN ('decision', 'bugfix', 'fact', 'architecture')
          AND tags NOT LIKE '%distilled%'
        ORDER BY updated_at DESC
        LIMIT 12
      `)
      .all(projectKey);

    if (rows.length < (dcfg.minRawMemories || 6)) {
      return { status: "skipped", reason: "below_threshold", rawCount: rows.length };
    }

    const cards = await callDistillerLlm(dcfg, projectKey, rows);
    const validRowIds = new Set(rows.map((r) => r.id));
    const supStmt = db.prepare(
      `UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`
    );

    let created = 0;
    let superseded = 0;
    for (const c of cards) {
      if (!c?.title || !c?.content) continue;
      const res = saveMemory(db, {
        projectKey,
        kind: ["architecture", "decision", "bugfix", "fact"].includes(c.kind)
          ? c.kind
          : "decision",
        title: c.title,
        content: c.content,
        tags: [...(Array.isArray(c.tags) ? c.tags : []), "distilled"],
        agent: "distiller",
        salience: 0.88,
        timestamp: now,
      });
      if (res.id) {
        created++;
        if (Array.isArray(c.replaces)) {
          for (const oldId of c.replaces) {
            if (validRowIds.has(Number(oldId))) {
              supStmt.run(res.id, now, Number(oldId));
              superseded++;
            }
          }
        }
      }
    }

    setMeta(db, metaKey, now);
    return { status: "ok", projectKey, rawReviewed: rows.length, created, superseded };
  } finally {
    closeDb();
  }
}

// Direct CLI/detached invocation
const isMain = process.argv[1] && process.argv[1].endsWith("distiller.mjs");
if (isMain) {
  const args = parseArgs(process.argv);
  distillProject(args.projectKey, { force: args.force })
    .then((res) => {
      if (args.force) console.log(JSON.stringify(res, null, 2));
    })
    .catch((err) => {
      logError("distiller", err);
    });
}
