// omni-mem v2.0: Native Node 24 node:sqlite cognitive memory engine
// WAL autocheckpoint + FTS5 + Bilingual Synonyms + 3-Gram Typo Rescue + Git Branch + Open Loops (todo) + Auto-GC + Drift
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DB_PATH,
  GLOBAL_PROJECT_KEY,
  ensureDataDirs,
  findGitRoot,
  loadConfig,
  normalizeFsPath,
  resolveProject,
} from "./paths.mjs";
import { cleanText, redactSecrets, stripMarkdownFileLinks } from "./redact.mjs";

const VALID_KINDS = new Set([
  "rule",
  "preference",
  "architecture",
  "decision",
  "bugfix",
  "fact",
  "todo",
  "session",
]);

const DEFAULT_SALIENCE = {
  rule: 0.96,
  preference: 0.94,
  todo: 0.88,
  architecture: 0.86,
  decision: 0.84,
  bugfix: 0.84,
  fact: 0.72,
  session: 0.56,
};

const STOPWORDS = new Set([
  // PT-BR function words, common verbs, conversational fillers
  "de", "da", "do", "das", "dos", "em", "no", "na", "nos", "nas", "um", "uma",
  "uns", "umas", "para", "pra", "pro", "com", "sem", "por", "que", "qual",
  "quais", "como", "onde", "quando", "porque", "porquê", "mas", "mais", "menos",
  "muito", "muita", "muitos", "muitas", "isso", "isto", "esse", "essa", "esses",
  "essas", "este", "esta", "estes", "estas", "aqui", "ali", "la", "tem", "ter",
  "tendo", "ser", "sendo", "esta", "estao", "estou", "estava", "estavam", "foi",
  "foram", "sao", "nao", "sim", "voce", "voces", "ele", "ela", "eles", "elas",
  "nosso", "nossa", "nossos", "meu", "minha", "seu", "sua", "sobre", "entre",
  "ate", "agora", "entao", "tambem", "ja", "so", "pode", "podem", "podemos",
  "fazer", "faz", "fez", "feito", "faremos", "criar", "usar", "ver", "tudo",
  "nada", "algo", "bem", "bom", "boa", "vai", "vou", "vamos", "gente", "coisa",
  "coisas", "tipo", "forma", "jeito", "tempo", "futuro", "apos", "depois",
  "antes", "olhar", "precisa", "precisamos", "quero", "quer", "saber", "achar",
  "deixar", "passar", "virar", "virarem", "bola", "neve", "melhor", "pior",
  "maior", "menor", "outro", "outra", "outros", "algum", "alguma", "alguns",
  "cada", "todo", "toda", "todos", "todas", "mesmo", "mesma", "ainda", "sempre",
  "nunca", "manda", "bala", "caso", "ponto", "parte", "vez", "vezes", "hoje",
  "ontem", "amanha", "novo", "nova", "novos", "velho", "certo", "claro", "legal",
  "otimo", "beleza", "valeu", "pouco", "quanto", "quase", "apenas", "somente",
  "assim", "porem", "contudo", "alem", "dentro", "fora", "cima", "baixo",
  "lado", "perto", "longe", "talvez", "senao", "necessario", "necessaria",
  "aplicar", "verificar", "verifique", "continue", "continuar", "melhorias",
  "melhoria", "funcionando", "funciona", "falha", "falhas", "erro", "erros",
  "sistema", "projeto", "arquivo", "arquivos", "subir", "seguida", "comportando",
  "upgrade", "monstro", "validacao",
  // EN function words, common verbs, fillers
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had",
  "are", "was", "were", "been", "being", "will", "would", "could", "should",
  "can", "not", "but", "what", "which", "who", "when", "where", "why", "how",
  "all", "any", "both", "each", "more", "most", "other", "some", "such", "into",
  "than", "too", "very", "just", "about", "there", "their", "then", "them",
  "these", "those", "your", "you", "our", "out", "use", "using", "make", "need",
  "want", "please", "thanks", "okay", "sure", "let", "now", "here", "time",
  "future", "look", "check", "work", "working", "good", "better", "best",
  "file", "files", "project", "system", "error", "errors", "issue", "issues",
]);

// Compact bilingual PT-BR/EN technical synonym clusters for offline semantic recall
const SYNONYM_GROUPS = [
  ["auth", "oauth", "login", "token", "credencial", "credenciais", "credential", "credentials"],
  ["sqlite", "banco", "database", "tabela", "schema", "fts5", "wal"],
  ["deploy", "vps", "bundle", "release", "producao", "production"],
  ["video", "crop", "render", "ffmpeg", "frame", "frames", "whisper", "legenda", "tts"],
  ["hook", "hooks", "lifecycle", "sessionstart", "preinvocation"],
  ["email", "gmail", "spam", "smtp", "outreach", "followup"],
  ["youtube", "tiktok", "instagram", "facebook", "autopilot", "vitrine"],
  ["sanitizar", "limpar", "limpeza", "prune", "vacuum", "compactar"],
  ["pendente", "pendencia", "pendencias", "todo", "bloqueio", "bloqueado", "blocker"],
];

const SYNONYM_MAP = new Map();
for (const group of SYNONYM_GROUPS) {
  for (const w of group) {
    SYNONYM_MAP.set(w, group.filter((x) => x !== w));
  }
}

let cachedDb = null;

export function openDb(dbPath = DB_PATH) {
  if (cachedDb && dbPath === DB_PATH) {
    try {
      if (cachedDb.isOpen !== false) return cachedDb;
    } catch {
      cachedDb = null;
    }
  }
  ensureDataDirs();
  const isNew = !fs.existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  // Always set busy_timeout FIRST before any write-locking PRAGMA (prevents SQLITE_BUSY on parallel hooks)
  db.exec(`PRAGMA busy_timeout = 5000;`);
  if (isNew) {
    db.exec(`PRAGMA auto_vacuum = INCREMENTAL;`);
  }
  const curJournal = String(db.prepare(`PRAGMA journal_mode;`).get()?.journal_mode || "").toLowerCase();
  if (curJournal !== "wal") {
    db.exec(`PRAGMA journal_mode = WAL;`);
  }
  db.exec(`
    PRAGMA wal_autocheckpoint = 100;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
  `);
  initSchema(db);
  if (dbPath === DB_PATH) cachedDb = db;
  return db;
}

export function closeDb() {
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      // ignore
    }
    cachedDb = null;
  }
}

function initSchema(db) {
  const ver = db.prepare(`PRAGMA user_version`).get()?.user_version || 0;
  if (ver >= 3) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      project_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root_path TEXT NOT NULL DEFAULT '',
      git_remote TEXT NOT NULL DEFAULT '',
      last_agent TEXT NOT NULL DEFAULT '',
      last_active_at INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_key TEXT NOT NULL DEFAULT '__global__',
      kind TEXT NOT NULL DEFAULT 'fact',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      agent TEXT NOT NULL DEFAULT 'unknown',
      session_id TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL DEFAULT '',
      salience REAL NOT NULL DEFAULT 0.7,
      confidence REAL NOT NULL DEFAULT 0.8,
      pinned INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      superseded_by INTEGER,
      fingerprint TEXT NOT NULL,
      access_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_accessed_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memories_proj_status
      ON memories(project_key, status, kind, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_fingerprint
      ON memories(project_key, fingerprint);
    CREATE INDEX IF NOT EXISTS idx_memories_session
      ON memories(session_id, kind);
    CREATE INDEX IF NOT EXISTS idx_memories_status_updated
      ON memories(status, updated_at);

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      title,
      content,
      tags,
      project_key,
      content='memories',
      content_rowid='id',
      tokenize='unicode61 remove_diacritics 2'
    );

    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, title, content, tags, project_key)
      VALUES (new.id, new.title, new.content, new.tags, new.project_key);
    END;

    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, title, content, tags, project_key)
      VALUES ('delete', old.id, old.title, old.content, old.tags, old.project_key);
    END;

    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, title, content, tags, project_key)
      VALUES ('delete', old.id, old.title, old.content, old.tags, old.project_key);
      INSERT INTO memories_fts(rowid, title, content, tags, project_key)
      VALUES (new.id, new.title, new.content, new.tags, new.project_key);
    END;

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      project_key TEXT NOT NULL,
      transcript_path TEXT NOT NULL DEFAULT '',
      byte_offset INTEGER NOT NULL DEFAULT 0,
      last_prompt_hash TEXT NOT NULL DEFAULT '',
      injected_ids_json TEXT NOT NULL DEFAULT '[]',
      files_touched_json TEXT NOT NULL DEFAULT '[]',
      commands_json TEXT NOT NULL DEFAULT '[]',
      errors_seen_json TEXT NOT NULL DEFAULT '[]',
      goal TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      turn_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_project
      ON sessions(project_key, updated_at DESC);

    CREATE TABLE IF NOT EXISTS relations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_key TEXT NOT NULL,
      src_memory_id INTEGER NOT NULL,
      rel TEXT NOT NULL,
      dst_entity TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(project_key, src_memory_id, rel, dst_entity)
    );

    CREATE INDEX IF NOT EXISTS idx_relations_dst
      ON relations(project_key, dst_entity);
  `);

  // Live migration for pre-v2.0 DBs lacking memories.branch
  const cols = db.prepare(`PRAGMA table_info(memories)`).all();
  if (!cols.some((c) => c.name === "branch")) {
    db.exec(`ALTER TABLE memories ADD COLUMN branch TEXT NOT NULL DEFAULT '';`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memories_branch
      ON memories(project_key, branch, status);
    PRAGMA user_version = 3;
  `);
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key);
  return row ? row.value : fallback;
}

export function setMeta(db, key, value) {
  db.prepare(`
    INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, String(value), Date.now());
}

export function normalizeTokens(text) {
  if (!text || typeof text !== "string") return [];
  const camelSplit = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const stripped = camelSplit
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const raw = stripped.match(/[a-z0-9][a-z0-9_.\-/]{1,42}/g) || [];
  const out = [];
  for (const tok of raw) {
    const clean = tok.replace(/^[._\-/]+|[._\-/]+$/g, "");
    if (clean.length < 3 || STOPWORDS.has(clean)) continue;
    out.push(clean);
    if (/[_./\-]/.test(clean)) {
      for (const part of clean.split(/[_./\-]+/)) {
        if (part.length >= 3 && !STOPWORDS.has(part)) out.push(part);
      }
    }
  }
  return Array.from(new Set(out));
}

export function extractTechnicalTokens(text) {
  if (!text || typeof text !== "string") return [];
  const tech = new Set();
  const matches =
    text.match(
      /\b[A-Za-z0-9_\-]+\.(?:mjs|cjs|js|ts|tsx|py|json|toml|md|sql|db|sh|ps1|exe|yaml|yml|env|html|css|svg)\b|\b[a-z]+_[a-z0-9_]+\b|\b[a-z]+[A-Z][A-Za-z0-9]+\b|\b(?:[A-Z]{2,}[0-9]*|#[0-9]{2,5}|localhost:\d+|https?:\/\/[^\s)]+)\b/g
    ) || [];
  for (const m of matches) {
    const norm = m
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/^#/, "");
    if (norm.length >= 2 && !STOPWORDS.has(norm)) tech.add(norm);
  }
  return Array.from(tech);
}

function expandSynonyms(tokens) {
  const expanded = new Set();
  for (const t of tokens) {
    const syns = SYNONYM_MAP.get(t);
    if (syns) {
      for (const s of syns) expanded.add(s);
    }
  }
  return Array.from(expanded).filter((s) => !tokens.includes(s));
}

function trigrams(str) {
  const s = ` ${str} `;
  const set = new Set();
  for (let i = 0; i <= s.length - 3; i++) {
    set.add(s.slice(i, i + 3));
  }
  return set;
}

export function trigramDice(a, b) {
  if (!a || !b || a.length < 4 || b.length < 4) return 0;
  if (Math.abs(a.length - b.length) > 4) return 0;
  const ta = trigrams(a);
  const tb = trigrams(b);
  let inter = 0;
  for (const g of ta) {
    if (tb.has(g)) inter++;
  }
  return (2 * inter) / (ta.size + tb.size);
}

export function computeFingerprint(kind, title, content) {
  const toks = normalizeTokens(`${title} ${content}`).slice(0, 40).sort();
  return crypto
    .createHash("sha1")
    .update(`${kind}|${toks.join(" ")}`)
    .digest("hex")
    .slice(0, 16);
}

export function jaccardSimilarity(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function upsertProject(db, project, agent = "") {
  const now = Date.now();
  const key = project?.projectKey || GLOBAL_PROJECT_KEY;
  const name = project?.name || "Global";
  const rootPath = project?.rootPath || "";
  const gitRemote = project?.gitRemote || "";
  const metaJson = JSON.stringify({
    branch: project?.branch || "",
    headSha: project?.headSha || "",
  });
  db.prepare(`
    INSERT INTO projects (project_key, name, root_path, git_remote, last_agent, last_active_at, meta_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_key) DO UPDATE SET
      name = CASE WHEN excluded.name != '' THEN excluded.name ELSE projects.name END,
      root_path = CASE WHEN excluded.root_path != '' THEN excluded.root_path ELSE projects.root_path END,
      git_remote = CASE WHEN excluded.git_remote != '' THEN excluded.git_remote ELSE projects.git_remote END,
      last_agent = CASE WHEN excluded.last_agent != '' THEN excluded.last_agent ELSE projects.last_agent END,
      last_active_at = MAX(projects.last_active_at, excluded.last_active_at),
      meta_json = CASE WHEN excluded.meta_json != '{"branch":"","headSha":""}' THEN excluded.meta_json ELSE projects.meta_json END
  `).run(key, name, rootPath, gitRemote, agent, now, metaJson);
}

export function saveMemory(db, input) {
  const cfg = loadConfig();
  const now = input.timestamp || Date.now();
  const kind = VALID_KINDS.has(input.kind) ? input.kind : "fact";
  const projectKey = input.projectKey || GLOBAL_PROJECT_KEY;
  const branch = String(input.branch || "").slice(0, 80);
  const title = cleanText(input.title || "", 110);
  const content = cleanText(input.content || "", 700);
  if (!title && !content) return { action: "skipped", reason: "empty" };
  const finalTitle = title || content.slice(0, 96);
  const finalContent = content || finalTitle;
  if (finalContent.length < 14) return { action: "skipped", reason: "too_short" };

  const tagsArr = Array.isArray(input.tags)
    ? input.tags
    : typeof input.tags === "string"
      ? input.tags.split(",")
      : [];
  const tags = Array.from(
    new Set(
      tagsArr
        .map((t) => redactSecrets(String(t || "").trim()))
        .filter((t) => t.length >= 2 && t.length <= 64)
    )
  )
    .slice(0, 12)
    .join(", ");

  const agent = input.agent || "manual";
  const sessionId = input.sessionId || "";
  const salience = Math.max(
    0.1,
    Math.min(1.0, Number(input.salience ?? DEFAULT_SALIENCE[kind] ?? 0.7))
  );
  const confidence = Math.max(0.1, Math.min(1.0, Number(input.confidence ?? 0.85)));
  const pinned =
    input.pinned !== undefined ? (input.pinned ? 1 : 0) : kind === "rule" ? 1 : 0;
  const fingerprint = computeFingerprint(kind, finalTitle, finalContent);

  if (kind === "session" && sessionId) {
    const existingSess = db
      .prepare(
        `SELECT id FROM memories WHERE session_id = ? AND kind = 'session' AND status = 'active' LIMIT 1`
      )
      .get(sessionId);
    if (existingSess) {
      db.prepare(`
        UPDATE memories
        SET title = ?, content = ?, tags = ?, project_key = ?, agent = ?, branch = COALESCE(NULLIF(?, ''), branch),
            fingerprint = ?, updated_at = ?, last_accessed_at = ?
        WHERE id = ?
      `).run(
        finalTitle,
        finalContent,
        tags,
        projectKey,
        agent,
        branch,
        fingerprint,
        now,
        now,
        existingSess.id
      );
      return { action: "updated", id: existingSess.id };
    }
  }

  // 1. Exact fingerprint dedup
  const exact = db
    .prepare(
      `SELECT id, content, tags, salience, pinned
       FROM memories
       WHERE project_key = ? AND fingerprint = ? AND status = 'active'
       LIMIT 1`
    )
    .get(projectKey, fingerprint);

  if (exact) {
    const mergedTags = mergeTagStrings(exact.tags, tags);
    const richerContent =
      finalContent.length > exact.content.length ? finalContent : exact.content;
    db.prepare(`
      UPDATE memories
      SET content = ?, tags = ?, branch = COALESCE(NULLIF(?, ''), branch),
          salience = MAX(salience, ?), pinned = MAX(pinned, ?),
          access_count = access_count + 1, updated_at = ?, last_accessed_at = ?
      WHERE id = ?
    `).run(richerContent, mergedTags, branch, salience, pinned, now, now, exact.id);
    return { action: "reinforced", id: exact.id };
  }

  // 2. Semantic/lexical dedup + superseding
  const supersedeIds = [];
  if (kind !== "session") {
    const newTokens = normalizeTokens(`${finalTitle} ${finalContent}`);
    const newTech = extractTechnicalTokens(`${finalTitle} ${finalContent} ${tags}`);
    const candidates = db
      .prepare(
        `SELECT id, title, content, tags, salience, pinned
         FROM memories
         WHERE project_key = ? AND kind = ? AND status = 'active'
         ORDER BY updated_at DESC
         LIMIT 60`
      )
      .all(projectKey, kind);

    const mergeThreshold = kind === "preference" ? 0.46 : 0.72;
    for (const cand of candidates) {
      const candTokens = normalizeTokens(`${cand.title} ${cand.content}`);
      const sim = jaccardSimilarity(newTokens, candTokens);
      if (sim >= mergeThreshold) {
        const mergedTags = mergeTagStrings(cand.tags, tags);
        const richerTitle = finalTitle.length >= cand.title.length ? finalTitle : cand.title;
        const richerContent =
          finalContent.length >= cand.content.length ? finalContent : cand.content;
        db.prepare(`
          UPDATE memories
          SET title = ?, content = ?, tags = ?, branch = COALESCE(NULLIF(?, ''), branch),
              salience = MAX(salience, ?), pinned = MAX(pinned, ?),
              access_count = access_count + 1, updated_at = ?, last_accessed_at = ?
          WHERE id = ?
        `).run(richerTitle, richerContent, mergedTags, branch, salience, pinned, now, now, cand.id);
        return { action: "merged", id: cand.id, similarity: Number(sim.toFixed(2)) };
      }

      if (
        !cand.pinned &&
        (kind === "bugfix" || kind === "decision" || kind === "architecture" || kind === "todo" || kind === "preference")
      ) {
        const candTech = extractTechnicalTokens(`${cand.title} ${cand.content} ${cand.tags}`);
        const sharedTech = newTech.filter((t) => candTech.includes(t));
        if (sim >= (kind === "preference" ? 0.35 : 0.5) || (sharedTech.length >= 1 && sim >= 0.34)) {
          supersedeIds.push(cand.id);
        }
      }
    }
  }

  // 3. Insert fresh memory
  const res = db
    .prepare(`
      INSERT INTO memories (
        project_key, kind, title, content, tags, agent, session_id, branch,
        salience, confidence, pinned, status, fingerprint,
        access_count, created_at, updated_at, last_accessed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, ?, ?, ?)
    `)
    .run(
      projectKey,
      kind,
      finalTitle,
      finalContent,
      tags,
      agent,
      sessionId,
      branch,
      salience,
      confidence,
      pinned,
      fingerprint,
      now,
      now,
      now
    );

  const memId = Number(res.lastInsertRowid);

  if (supersedeIds.length) {
    const supStmt = db.prepare(
      `UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`
    );
    for (const oldId of supersedeIds.slice(0, 3)) {
      supStmt.run(memId, now, oldId);
    }
  }

  if (Array.isArray(input.entities) && input.entities.length) {
    const insRel = db.prepare(`
      INSERT OR IGNORE INTO relations (project_key, src_memory_id, rel, dst_entity, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const ent of input.entities.slice(0, 10)) {
      if (ent && typeof ent === "string") {
        insRel.run(projectKey, memId, "touches", ent.slice(0, 140), now);
      }
    }
    if (kind === "bugfix") {
      const primaryEnt = input.entities[0];
      if (primaryEnt) {
        const oldForFile = db
          .prepare(`
            SELECT m.id FROM memories m
            JOIN relations r ON r.src_memory_id = m.id
            WHERE m.project_key = ? AND m.kind = 'bugfix' AND m.status = 'active'
              AND m.pinned = 0 AND r.dst_entity = ?
            ORDER BY m.updated_at DESC
            LIMIT -1 OFFSET ?
          `)
          .all(projectKey, primaryEnt.slice(0, 140), cfg.maxPerFileBugfixes || 3);
        const supStmt = db.prepare(
          `UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`
        );
        for (const o of oldForFile) supStmt.run(memId, now, o.id);
      }
    }
  }

  const writes = Number(getMeta(db, "writes_since_gc", "0")) + 1;
  setMeta(db, "writes_since_gc", writes);

  return {
    action: "inserted",
    id: memId,
    superseded: supersedeIds.slice(0, 3),
  };
}

// Auto-close matching open loops (kind='todo') when a fix/decision/approval lands on the same topic/file
export function resolveMatchingTodos(db, { projectKey, text = "", entities = [], resolvedById = null, timestamp = 0, explicitClosure = false }) {
  if (!projectKey || projectKey === GLOBAL_PROJECT_KEY) return [];
  const activeTodos = db
    .prepare(
      `SELECT id, title, content, tags FROM memories
       WHERE project_key = ? AND kind = 'todo' AND status = 'active' AND pinned = 0`
    )
    .all(projectKey);
  if (!activeTodos.length) return [];

  const now = timestamp || Date.now();
  const resTokens = normalizeTokens(text);
  const resTech = extractTechnicalTokens(`${text} ${entities.join(" ")}`);
  const codeFiles = entities
    .filter((e) => typeof e === "string" && /\.[a-z0-9]{1,5}$/i.test(e))
    .map((e) => e.toLowerCase());
  const entLow = new Set(entities.map((e) => String(e || "").toLowerCase()));
  const closed = [];
  const upd = db.prepare(
    `UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`
  );

  for (const todo of activeTodos) {
    const tTokens = normalizeTokens(`${todo.title} ${todo.content} ${todo.tags}`);
    const tTech = extractTechnicalTokens(`${todo.title} ${todo.content} ${todo.tags}`);
    const sharedTech = resTech.filter((t) => tTech.includes(t) || entLow.has(t));
    const sim = jaccardSimilarity(resTokens, tTokens);

    const todoRelFiles = db
      .prepare(`SELECT dst_entity FROM relations WHERE src_memory_id = ? AND rel = 'touches'`)
      .all(todo.id)
      .map((r) => String(r.dst_entity || "").toLowerCase());
    const sharedCodeFile = codeFiles.some(
      (cf) =>
        todoRelFiles.includes(cf) ||
        String(todo.tags || "").toLowerCase().includes(cf) ||
        String(todo.content || "").toLowerCase().includes(path.posix.basename(cf))
    );

    if (
      sim >= 0.38 ||
      (sharedTech.length >= 1 && sim >= 0.16) ||
      (sharedCodeFile && (explicitClosure || sim >= 0.12))
    ) {
      upd.run(resolvedById, now, todo.id);
      closed.push(todo.id);
    }
  }
  return closed;
}

export function completeTodo(db, id) {
  const now = Date.now();
  const row = db
    .prepare(`SELECT id, kind, status, title FROM memories WHERE id = ?`)
    .get(Number(id));
  if (!row) return { completed: 0, id: Number(id), reason: "not_found" };
  const res = db
    .prepare(`UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'active'`)
    .run(now, Number(id));
  return { completed: res.changes, id: Number(id), kind: row.kind, title: row.title };
}

export function getProjectNamesMap(db) {
  const map = new Map();
  const rows = db.prepare(`SELECT project_key, name FROM projects`).all();
  for (const r of rows) {
    if (r.project_key && r.name) map.set(r.project_key, r.name);
  }
  return map;
}

const GENERIC_PROJECT_NAMES = new Set([
  "global",
  "projetos",
  "projects",
  "project",
  "workspace",
  "codex",
  "claude",
  "antigravity",
  "users",
  "documents",
  "desktop",
  "temp",
]);

export function findMentionedProjects(db, prompt, currentProjectKey = "") {
  if (!prompt || typeof prompt !== "string" || prompt.length < 5) return [];
  const normPrompt = prompt
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const collapsedPrompt = normPrompt.replace(/[-_]+/g, " ");

  const rows = db
    .prepare(
      `SELECT project_key, name FROM projects
       WHERE project_key != '__global__' AND project_key != ?
       ORDER BY length(name) DESC`
    )
    .all(currentProjectKey || "");

  const matched = [];
  for (const r of rows) {
    const rawName = String(r.name || "").trim();
    const normName = rawName
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
    if (normName.length < 5 || GENERIC_PROJECT_NAMES.has(normName)) continue;
    const altName = normName.replace(/[-_]+/g, " ");
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx1 = new RegExp(`(?:^|[^a-z0-9])${esc(normName)}(?:$|[^a-z0-9])`, "i");
    const rx2 = new RegExp(`(?:^|[^a-z0-9])${esc(altName)}(?:$|[^a-z0-9])`, "i");
    if (rx1.test(normPrompt) || rx2.test(collapsedPrompt)) {
      if (!matched.includes(r.project_key)) matched.push(r.project_key);
      if (matched.length >= 2) break;
    }
  }
  return matched;
}

export function inferProjectFromFiles(db, rawFiles = [], fallbackProject = null) {
  if (!Array.isArray(rawFiles) || !rawFiles.length) return fallbackProject;
  const fallbackKey = fallbackProject?.projectKey || GLOBAL_PROJECT_KEY;
  const fallbackRootLow = fallbackProject?.rootPath
    ? normalizeFsPath(fallbackProject.rootPath).toLowerCase() + "/"
    : "";

  const registered = db
    .prepare(
      `SELECT project_key, root_path FROM projects
       WHERE project_key != '__global__' AND length(project_key) >= 10
       ORDER BY length(project_key) DESC`
    )
    .all();

  const counts = new Map();
  let fallbackHits = 0;

  for (const rf of rawFiles) {
    const norm = normalizeFsPath(rf);
    if (!norm || !/^[A-Za-z]:\/|^\//.test(norm)) continue;
    const low = norm.toLowerCase();
    if (fallbackRootLow && low.startsWith(fallbackRootLow)) {
      fallbackHits++;
      continue;
    }

    let matchedKey = "";
    for (const p of registered) {
      const pLow = p.project_key.toLowerCase();
      if (low.startsWith(pLow + "/")) {
        matchedKey = p.root_path || p.project_key;
        break;
      }
    }
    if (!matchedKey) {
      const gitRoot = findGitRoot(path.dirname(norm));
      if (gitRoot && gitRoot.toLowerCase() !== fallbackKey) {
        matchedKey = gitRoot;
      }
    }
    if (matchedKey) {
      const resolvedKey = matchedKey.toLowerCase();
      if (resolvedKey === fallbackKey) {
        fallbackHits++;
      } else {
        const entry = counts.get(resolvedKey) || { root: matchedKey, count: 0 };
        entry.count++;
        counts.set(resolvedKey, entry);
      }
    }
  }

  let best = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count) best = entry;
  }

  if (
    best &&
    (fallbackKey === GLOBAL_PROJECT_KEY ||
      best.count > fallbackHits ||
      (fallbackHits === 0 && best.count >= 1))
  ) {
    return resolveProject(best.root);
  }
  return fallbackProject;
}

export function getMemoryDriftMap(db, memoryIds, fallbackProjectRoot = "") {
  const driftMap = new Map();
  if (!memoryIds?.length) return driftMap;
  const placeholders = memoryIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT r.src_memory_id, r.dst_entity, m.project_key, p.root_path
       FROM relations r
       JOIN memories m ON m.id = r.src_memory_id
       LEFT JOIN projects p ON p.project_key = m.project_key
       WHERE r.rel = 'touches' AND r.src_memory_id IN (${placeholders})`
    )
    .all(...memoryIds);
  for (const r of rows) {
    const ent = r.dst_entity;
    if (!ent || /^https?:\/\//i.test(ent)) continue;
    const baseRoot =
      (r.root_path && fs.existsSync(r.root_path) ? r.root_path : "") ||
      (r.project_key && r.project_key !== GLOBAL_PROJECT_KEY && fs.existsSync(r.project_key)
        ? r.project_key
        : "") ||
      fallbackProjectRoot;
    if (!baseRoot && !path.isAbsolute(ent)) continue;
    const full = path.isAbsolute(ent) ? ent : path.join(baseRoot, ent);
    let exists = true;
    try {
      exists = fs.existsSync(full);
    } catch {
      exists = true;
    }
    if (!exists) {
      const list = driftMap.get(r.src_memory_id) || [];
      if (!list.includes(ent)) list.push(ent);
      driftMap.set(r.src_memory_id, list);
    }
  }
  return driftMap;
}

function mergeTagStrings(a, b) {
  const parts = [...String(a || "").split(","), ...String(b || "").split(",")]
    .map((x) => x.trim())
    .filter(Boolean);
  return Array.from(new Set(parts)).slice(0, 14).join(", ");
}

function buildFtsQuery(rawQuery) {
  const baseTokens = normalizeTokens(rawQuery).slice(0, 8);
  const synTokens = expandSynonyms(baseTokens).slice(0, 6);
  const all = Array.from(new Set([...baseTokens, ...synTokens]));
  if (!all.length) return "";
  return all
    .map((t) => {
      const safe = t.replace(/"/g, "");
      if (!safe) return "";
      return safe.length >= 4 ? `"${safe}"*` : `"${safe}"`;
    })
    .filter(Boolean)
    .join(" OR ");
}

function computeRetentionValue(row, now, cfg) {
  const ageDays = Math.max(0, (now - row.updated_at) / 86400000);
  const halfLife = cfg.halfLifeDays[row.kind] || 60;
  const decay = Math.exp(-Math.LN2 * (ageDays / halfLife));
  // Log-dampened & age-decayed access boost prevents old high-hit rows from monopolizing boot slots forever
  const accessBoost =
    Math.min(0.14, 0.03 * Math.log1p(row.access_count || 0)) * (0.25 + 0.75 * decay);
  const pinBoost = row.pinned ? 1.0 : 0;
  return (row.salience || 0.6) * (0.4 + 0.6 * decay) + accessBoost + pinBoost;
}

function evaluateLexicalOverlap(queryTokens, queryTech, synTokens, row) {
  const docText = `${row.title || ""} ${row.content || ""} ${row.tags || ""}`;
  const docTokens = normalizeTokens(docText);
  const docSet = new Set(docTokens);
  const docLow = docText
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  const matched = [];
  const fuzzyMatched = [];
  for (const qt of queryTokens) {
    if (
      docSet.has(qt) ||
      (qt.length >= 4 && docTokens.some((dt) => dt.startsWith(qt) || qt.startsWith(dt)))
    ) {
      matched.push(qt);
    } else if (qt.length >= 5) {
      // 3-gram Dice typo rescue (e.g. "sanitzar" -> "sanitizar", "youtub_pub" -> "youtube_pub")
      const best = docTokens.reduce((mx, dt) => Math.max(mx, trigramDice(qt, dt)), 0);
      if (best >= 0.62) {
        fuzzyMatched.push(qt);
      }
    }
  }

  const synMatched = [];
  for (const st of synTokens) {
    if (docSet.has(st)) synMatched.push(st);
  }

  const matchedTech = [];
  for (const tt of queryTech) {
    if (docLow.includes(tt)) {
      matchedTech.push(tt);
    } else if (tt.length >= 5) {
      const best = docTokens.reduce((mx, dt) => Math.max(mx, trigramDice(tt, dt)), 0);
      if (best >= 0.64) matchedTech.push(tt);
    }
  }

  const effectiveMatched = matched.length + fuzzyMatched.length * 0.9 + Math.min(1.5, synMatched.length * 0.65);
  const denom = Math.max(1, Math.min(queryTokens.length, 6));
  const coverage = Math.min(1, effectiveMatched / denom);
  return { matched, fuzzyMatched, synMatched, matchedTech, effectiveMatched, coverage };
}

function computeScore(
  row,
  { projectKey, extraProjectKeys = [], branch = "", bm25Raw, now, cfg, lexical = null, strictLexical = false }
) {
  const bm25Norm = bm25Raw !== null ? 1 / (1 + Math.abs(bm25Raw) * 0.35) : 0.35;
  const ageDays = Math.max(0, (now - row.updated_at) / 86400000);
  const halfLife = cfg.halfLifeDays[row.kind] || 60;
  const recency = Math.exp(-Math.LN2 * (ageDays / halfLife));
  const accessBoost =
    Math.min(0.1, 0.025 * Math.log1p(row.access_count || 0)) * (0.25 + 0.75 * recency);
  const pinBoost = row.pinned ? 0.1 : 0;
  const branchBoost = branch && row.branch && row.branch === branch ? 0.08 : 0;
  let scopeBoost = 0;
  if (projectKey && row.project_key === projectKey) scopeBoost = 0.14;
  else if (extraProjectKeys.includes(row.project_key)) scopeBoost = 0.14;
  else if (row.project_key === GLOBAL_PROJECT_KEY) scopeBoost = 0.06;

  if (strictLexical && lexical) {
    const lexStrength = Math.min(
      1,
      bm25Norm * 0.42 +
        lexical.coverage * 0.46 +
        (lexical.matchedTech.length > 0 ? 0.28 : 0)
    );
    return (
      lexStrength * 0.66 +
      (row.salience || 0.6) * 0.11 +
      recency * 0.08 +
      scopeBoost * 0.07 +
      branchBoost * 0.04 +
      accessBoost * 0.04
    );
  }

  return (
    bm25Norm * 0.4 +
    (row.salience || 0.6) * 0.22 +
    recency * 0.18 +
    scopeBoost +
    branchBoost +
    pinBoost +
    accessBoost
  );
}

export function searchMemories(
  db,
  {
    query = "",
    projectKey = "",
    extraProjectKeys = [],
    branch = "",
    kinds = null,
    limit = 10,
    includeGlobal = true,
    excludeIds = [],
    minScore = 0,
    strictLexical = false,
    touch = false,
  } = {}
) {
  const cfg = loadConfig();
  const now = Date.now();
  const excludeSet = new Set(excludeIds.map(Number));
  const queryTokens = normalizeTokens(query);
  const queryTech = extractTechnicalTokens(query);
  const synTokens = expandSynonyms(queryTokens);
  const ftsQuery = buildFtsQuery(query);

  if (strictLexical && !queryTokens.length && !queryTech.length) {
    return [];
  }

  const scopedKeys = [];
  if (projectKey) {
    scopedKeys.push(projectKey);
    for (const ek of extraProjectKeys || []) {
      if (ek && !scopedKeys.includes(ek)) scopedKeys.push(ek);
    }
    if (includeGlobal && !scopedKeys.includes(GLOBAL_PROJECT_KEY)) {
      scopedKeys.push(GLOBAL_PROJECT_KEY);
    }
  }
  const scopeClause = scopedKeys.length
    ? `AND m.project_key IN (${scopedKeys.map(() => "?").join(",")})`
    : "";

  const rows = [];
  const seenIds = new Set();

  if (ftsQuery) {
    try {
      const sql = `
        SELECT m.*, bm25(memories_fts, 4.0, 2.0, 3.0, 0.5) AS rank
        FROM memories_fts
        JOIN memories m ON m.id = memories_fts.rowid
        WHERE memories_fts MATCH ?
          AND m.status = 'active'
          ${scopeClause}
        ORDER BY rank
        LIMIT 80
      `;
      const params = [ftsQuery, ...scopedKeys];
      for (const r of db.prepare(sql).all(...params)) {
        rows.push(r);
        seenIds.add(r.id);
      }
    } catch {
      // fall through to typo rescue / LIKE fallback
    }

    // 3-gram typo rescue: if FTS5 found < 3 candidates on a real query, scan active project memories (<= 100 rows, ~1ms)
    if (rows.length < 3 && (queryTokens.some((t) => t.length >= 5) || queryTech.length > 0)) {
      const sql = `
        SELECT m.*, NULL AS rank
        FROM memories m
        WHERE m.status = 'active'
          ${scopeClause}
        ORDER BY m.updated_at DESC
        LIMIT 120
      `;
      for (const r of db.prepare(sql).all(...scopedKeys)) {
        if (!seenIds.has(r.id)) {
          rows.push(r);
          seenIds.add(r.id);
        }
      }
    }
  } else if (!strictLexical) {
    const sql = `
      SELECT m.*, NULL AS rank
      FROM memories m
      WHERE m.status = 'active'
        ${scopeClause}
      ORDER BY m.pinned DESC, m.salience DESC, m.updated_at DESC
      LIMIT 80
    `;
    rows.push(...db.prepare(sql).all(...scopedKeys));
  }

  const kindSet = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null;
  const scored = [];
  for (const r of rows) {
    if (excludeSet.has(r.id)) continue;
    if (kindSet && !kindSet.has(r.kind)) continue;

    let lexical = null;
    if (strictLexical || (query && r.rank === null)) {
      lexical = evaluateLexicalOverlap(queryTokens, queryTech, synTokens, r);
      const passesLexicalGate =
        lexical.matchedTech.length >= 1 ||
        (lexical.effectiveMatched >= 1.8 && lexical.coverage >= 0.3) ||
        (lexical.matched.length >= 1 && lexical.synMatched.length >= 1 && lexical.coverage >= 0.25);
      if (!passesLexicalGate) continue;
    }

    const score = computeScore(r, {
      projectKey,
      extraProjectKeys,
      branch,
      bm25Raw: typeof r.rank === "number" ? r.rank : null,
      now,
      cfg,
      lexical,
      strictLexical,
    });
    if (score >= minScore) {
      scored.push({ ...r, score: Number(score.toFixed(4)) });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.updated_at - a.updated_at);
  const top = scored.slice(0, limit);

  if (touch && top.length) {
    const upd = db.prepare(
      `UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?`
    );
    for (const item of top) upd.run(now, item.id);
  }
  return top;
}

export function getBootContext(db, projectKey, cfg = loadConfig(), { branch = "", projectRoot = "" } = {}) {
  const now = Date.now();
  const projectCore =
    projectKey && projectKey !== GLOBAL_PROJECT_KEY
      ? db
          .prepare(
            `SELECT * FROM memories
             WHERE project_key = ? AND status = 'active' AND kind NOT IN ('session', 'todo')
             ORDER BY pinned DESC, salience DESC, updated_at DESC
             LIMIT 28`
          )
          .all(projectKey)
      : [];

  const openTodos =
    projectKey && projectKey !== GLOBAL_PROJECT_KEY
      ? db
          .prepare(
            `SELECT * FROM memories
             WHERE project_key = ? AND status = 'active' AND kind = 'todo'
             ORDER BY updated_at DESC
             LIMIT 3`
          )
          .all(projectKey)
      : [];

  const globalCore = db
    .prepare(
      `SELECT * FROM memories
       WHERE project_key = '__global__' AND status = 'active' AND kind IN ('rule', 'preference', 'architecture', 'fact')
       ORDER BY pinned DESC, salience DESC, updated_at DESC
       LIMIT 10`
    )
    .all();

  const recentSessions =
    projectKey && projectKey !== GLOBAL_PROJECT_KEY
      ? db
          .prepare(
            `SELECT * FROM memories
             WHERE project_key = ? AND status = 'active' AND kind = 'session'
             ORDER BY updated_at DESC
             LIMIT 3`
          )
          .all(projectKey)
      : db
          .prepare(
            `SELECT * FROM memories
             WHERE status = 'active' AND kind = 'session'
             ORDER BY updated_at DESC
             LIMIT 3`
          )
          .all();

  const coreDrift = getMemoryDriftMap(
    db,
    projectCore.map((r) => r.id),
    projectRoot || (projectKey !== GLOBAL_PROJECT_KEY ? projectKey : "")
  );

  const scoreAndSort = (arr, driftMap = null) =>
    arr
      .map((r) => {
        const driftPenalty = driftMap && !r.pinned && driftMap.has(r.id) ? 0.22 : 0;
        return {
          ...r,
          score:
            computeRetentionValue(r, now, cfg) +
            (branch && r.branch && r.branch === branch ? 0.12 : 0) -
            driftPenalty,
        };
      })
      .sort((a, b) => b.score - a.score);

  const coreLimit = Math.max(6, cfg.maxSessionStartMemories - 5);
  const maxBootPreferences = 3;
  const sortedCore = scoreAndSort(projectCore, coreDrift);
  const balancedCore = [];
  let prefCount = 0;
  for (const item of sortedCore) {
    if (item.kind === "preference") {
      if (prefCount >= maxBootPreferences) continue;
      prefCount++;
    }
    balancedCore.push(item);
    if (balancedCore.length >= coreLimit) break;
  }

  return {
    projectCore: balancedCore,
    openTodos,
    globalCore: scoreAndSort(globalCore).slice(0, 6),
    recentSessions,
  };
}

export function getSessionState(db, sessionId) {
  if (!sessionId) return null;
  const row = db
    .prepare(`SELECT * FROM sessions WHERE session_id = ?`)
    .get(sessionId);
  if (!row) return null;
  return {
    ...row,
    injectedIds: safeJsonParse(row.injected_ids_json, []),
    filesTouched: safeJsonParse(row.files_touched_json, []),
    commands: safeJsonParse(row.commands_json, []),
    errorsSeen: safeJsonParse(row.errors_seen_json, []),
  };
}

export function upsertSessionState(db, state) {
  const now = Date.now();
  const existing = getSessionState(db, state.sessionId);
  if (!existing) {
    db.prepare(`
      INSERT INTO sessions (
        session_id, agent, project_key, transcript_path, byte_offset,
        last_prompt_hash, injected_ids_json, files_touched_json,
        commands_json, errors_seen_json, goal, summary, turn_count,
        started_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      state.sessionId,
      state.agent || "unknown",
      state.projectKey || GLOBAL_PROJECT_KEY,
      state.transcriptPath || "",
      state.byteOffset || 0,
      state.lastPromptHash || "",
      JSON.stringify(state.injectedIds || []),
      JSON.stringify(state.filesTouched || []),
      JSON.stringify(state.commands || []),
      JSON.stringify(state.errorsSeen || []),
      state.goal || "",
      state.summary || "",
      state.turnCount || 0,
      state.startedAt || now,
      now
    );
  } else {
    db.prepare(`
      UPDATE sessions SET
        agent = COALESCE(NULLIF(?, ''), agent),
        project_key = COALESCE(NULLIF(?, ''), project_key),
        transcript_path = COALESCE(NULLIF(?, ''), transcript_path),
        byte_offset = ?,
        last_prompt_hash = ?,
        injected_ids_json = ?,
        files_touched_json = ?,
        commands_json = ?,
        errors_seen_json = ?,
        goal = ?,
        summary = ?,
        turn_count = ?,
        updated_at = ?
      WHERE session_id = ?
    `).run(
      state.agent ?? existing.agent,
      state.projectKey ?? existing.project_key,
      state.transcriptPath ?? existing.transcript_path,
      state.byteOffset ?? existing.byte_offset,
      state.lastPromptHash ?? existing.last_prompt_hash,
      JSON.stringify(state.injectedIds ?? existing.injectedIds),
      JSON.stringify(state.filesTouched ?? existing.filesTouched),
      JSON.stringify(state.commands ?? existing.commands),
      JSON.stringify(state.errorsSeen ?? existing.errorsSeen),
      state.goal ?? existing.goal,
      state.summary ?? existing.summary,
      state.turnCount ?? existing.turn_count,
      now,
      state.sessionId
    );
  }
}

export function forgetMemory(db, { id = null, query = "", projectKey = "" } = {}) {
  const now = Date.now();
  if (id !== null && id !== undefined) {
    const res = db
      .prepare(`UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?`)
      .run(now, Number(id));
    return { archived: res.changes };
  }
  if (query) {
    const matches = searchMemories(db, { query, projectKey, limit: 5, includeGlobal: true });
    if (!matches.length) return { archived: 0, ids: [] };
    const upd = db.prepare(
      `UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?`
    );
    for (const m of matches) upd.run(now, m.id);
    return { archived: matches.length, ids: matches.map((m) => m.id) };
  }
  return { archived: 0 };
}

export function restoreMemory(db, id) {
  const now = Date.now();
  const row = db.prepare(`SELECT id, title, content FROM memories WHERE id = ?`).get(Number(id));
  if (!row) return { restored: 0 };
  const cleanTitle = row.title.replace(/\*\*/g, "").trim();
  const cleanContent = row.content.replace(/\*\*/g, "").trim();
  const res = db
    .prepare(
      `UPDATE memories SET status = 'active', superseded_by = NULL, title = ?, content = ?, updated_at = ? WHERE id = ?`
    )
    .run(cleanTitle, cleanContent, now, Number(id));
  return { restored: res.changes, id: Number(id) };
}

export function getTimeline(db, { projectKey = "", limit = 20 } = {}) {
  if (projectKey) {
    return db
      .prepare(
        `SELECT id, project_key, kind, title, content, tags, agent, branch, salience, pinned, updated_at
         FROM memories
         WHERE status = 'active' AND (project_key = ? OR project_key = '__global__')
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(projectKey, limit);
  }
  return db
    .prepare(
      `SELECT id, project_key, kind, title, content, tags, agent, branch, salience, pinned, updated_at
       FROM memories
       WHERE status = 'active'
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .all(limit);
}

// Precision noise filter (does NOT match legitimate bold diagnoses!)
const NOISE_CONTENT_RX =
  /(enviad[oa] ao (?:caller|agente (?:pai|principal))|sent to parent agent|via `send_message`|File "<string>", line \d+|\[eval\]:\d+|No linha:\d+ caractere:\d+|No output from the command|Atomic edit aborted|Failed \(retry all intended edits|No edits were applied|cannot kill task|Command output:\s*False\b|aguardando (?:o fim|a conclus[aã]o|diagn[oó]stico)|^aguardando\s+|estou re-renderizando .* agora|validando os `?24`? frames .* para te entregar|The following is the Codex agent history added since your last approval|\.gemini\/antigravity\/brain\/|Fix \([^)]*\):\s*Command exited with code \d+|Captura bloqueios\/pend[eê]ncias|Desculpe,\s*mas mesmo com autoriza[çc][aã]o declarada|n[aã]o posso atender a essa)/i;

export function runGarbageCollection(db, opts = {}) {
  const cfg = loadConfig();
  const now = opts.now || Date.now();
  const sessionTtlDays = opts.sessionTtlDays ?? cfg.sessionTtlDays ?? 14;
  const todoTtlDays = opts.todoTtlDays ?? cfg.todoTtlDays ?? 7;
  const unaccessedTtlDays = opts.unaccessedTtlDays ?? cfg.unaccessedTtlDays ?? 45;
  const purgeAfterDays = opts.purgeAfterDays ?? cfg.purgeAfterDays ?? 60;
  const staleCursorDays = opts.staleCursorDays ?? cfg.staleCursorDays ?? 45;
  const maxCore = opts.maxCorePerProject ?? cfg.maxCorePerProject ?? 80;
  const maxSessions = opts.maxSessionsPerProject ?? cfg.maxSessionsPerProject ?? 12;
  const maxTodos = opts.maxTodosPerProject ?? cfg.maxTodosPerProject ?? 8;

  const stats = {
    noiseArchived: 0,
    ttlSessionsArchived: 0,
    ttlTodosArchived: 0,
    ttlUnaccessedArchived: 0,
    capCoreEvicted: 0,
    capSessionsEvicted: 0,
    capTodosEvicted: 0,
    purgedMemories: 0,
    purgedRelations: 0,
    purgedSessionCursors: 0,
    purgedGhostSessions: 0,
    normalizedLinks: 0,
    dedupedPreferences: 0,
  };

  // 1. Archive precision-matched noise (never touch pinned/rule)
  const activeNonPinned = db
    .prepare(
      `SELECT id, title, content FROM memories
       WHERE status = 'active' AND pinned = 0 AND kind != 'rule'`
    )
    .all();
  const archStmt = db.prepare(
    `UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?`
  );
  for (const row of activeNonPinned) {
    if (NOISE_CONTENT_RX.test(`${row.title} ${row.content}`)) {
      archStmt.run(now, row.id);
      stats.noiseArchived++;
    }
  }

  // 1b. Deep hygiene: strip markdown file:// link bloat & deduplicate near-identical preferences per project
  if (opts.deep) {
    const linkRows = db
      .prepare(
        `SELECT id, title, content FROM memories
         WHERE status = 'active' AND (title LIKE '%](file:///%' OR content LIKE '%](file:///%' OR title LIKE '%](<%')`
      )
      .all();
    const updLink = db.prepare(
      `UPDATE memories SET title = ?, content = ?, updated_at = ? WHERE id = ?`
    );
    for (const r of linkRows) {
      const cleanContent = stripMarkdownFileLinks(r.content);
      const hadLinkInTitle = /\]\(\s*<?(?:file:\/\/\/|[A-Za-z]:[\\/])/i.test(r.title);
      let cleanTitle = stripMarkdownFileLinks(r.title);
      if ((hadLinkInTitle || cleanTitle.length < 36) && cleanContent.length > 20) {
        cleanTitle = cleanText(cleanContent, 100);
      }
      if (cleanTitle !== r.title || cleanContent !== r.content) {
        updLink.run(cleanTitle, cleanContent, now, r.id);
        stats.normalizedLinks++;
      }
    }

    const prefProjects = db
      .prepare(`SELECT DISTINCT project_key FROM memories WHERE status = 'active' AND kind = 'preference'`)
      .all();
    const supPref = db.prepare(
      `UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?`
    );
    for (const { project_key } of prefProjects) {
      const prefs = db
        .prepare(
          `SELECT id, title, content FROM memories
           WHERE project_key = ? AND status = 'active' AND kind = 'preference'
           ORDER BY updated_at DESC`
        )
        .all(project_key);
      const kept = [];
      for (const p of prefs) {
        const toks = normalizeTokens(`${p.title} ${p.content}`);
        const dupOf = kept.find((k) => jaccardSimilarity(toks, k.toks) >= 0.45);
        if (dupOf) {
          supPref.run(dupOf.id, now, p.id);
          stats.dedupedPreferences++;
        } else {
          kept.push({ id: p.id, toks });
        }
      }
    }
  }

  // 2. TTL archive: sessions (>14d), open todos (>7d), unaccessed low/med core (>45d)
  stats.ttlSessionsArchived = db
    .prepare(
      `UPDATE memories SET status = 'archived', updated_at = ?
       WHERE status = 'active' AND kind = 'session' AND pinned = 0 AND updated_at < ?`
    )
    .run(now, now - sessionTtlDays * 86400000).changes;

  stats.ttlTodosArchived = db
    .prepare(
      `UPDATE memories SET status = 'archived', updated_at = ?
       WHERE status = 'active' AND kind = 'todo' AND pinned = 0 AND updated_at < ?`
    )
    .run(now, now - todoTtlDays * 86400000).changes;

  stats.ttlUnaccessedArchived = db
    .prepare(
      `UPDATE memories SET status = 'archived', updated_at = ?
       WHERE status = 'active' AND pinned = 0 AND kind NOT IN ('rule', 'preference', 'session', 'todo')
         AND access_count = 0 AND salience < 0.80 AND updated_at < ?`
    )
    .run(now, now - unaccessedTtlDays * 86400000).changes;

  // 3. Enforce O(1) Hard Caps per project
  const projRows = db
    .prepare(`SELECT DISTINCT project_key FROM memories WHERE status = 'active'`)
    .all();
  for (const { project_key } of projRows) {
    const core = db
      .prepare(
        `SELECT id, kind, salience, pinned, access_count, updated_at
         FROM memories
         WHERE project_key = ? AND status = 'active' AND pinned = 0
           AND kind NOT IN ('rule', 'preference', 'session', 'todo')`
      )
      .all(project_key);
    if (core.length > maxCore) {
      core.sort(
        (a, b) => computeRetentionValue(b, now, cfg) - computeRetentionValue(a, now, cfg)
      );
      for (const victim of core.slice(maxCore)) {
        archStmt.run(now, victim.id);
        stats.capCoreEvicted++;
      }
    }

    const sess = db
      .prepare(
        `SELECT id FROM memories
         WHERE project_key = ? AND status = 'active' AND kind = 'session' AND pinned = 0
         ORDER BY updated_at DESC
         LIMIT -1 OFFSET ?`
      )
      .all(project_key, maxSessions);
    for (const victim of sess) {
      archStmt.run(now, victim.id);
      stats.capSessionsEvicted++;
    }

    const todos = db
      .prepare(
        `SELECT id FROM memories
         WHERE project_key = ? AND status = 'active' AND kind = 'todo' AND pinned = 0
         ORDER BY updated_at DESC
         LIMIT -1 OFFSET ?`
      )
      .all(project_key, maxTodos);
    for (const victim of todos) {
      archStmt.run(now, victim.id);
      stats.capTodosEvicted++;
    }
  }

  // 4. Physical DELETE purge of old archived/superseded rows + orphan relations + ghost/stale session cursors
  const purgeCutoff = now - purgeAfterDays * 86400000;
  stats.purgedMemories = db
    .prepare(
      `DELETE FROM memories WHERE status IN ('archived', 'superseded') AND updated_at < ?`
    )
    .run(purgeCutoff).changes;

  stats.purgedRelations = db
    .prepare(
      `DELETE FROM relations WHERE src_memory_id NOT IN (SELECT id FROM memories)`
    )
    .run().changes;

  if (opts.deep) {
    stats.purgedRelations += db
      .prepare(
        `DELETE FROM relations
         WHERE dst_entity LIKE '%/.gemini/antigravity/brain/%'
            OR dst_entity LIKE '%/.codex/.tmp/%'
            OR dst_entity LIKE 'tmp/%'
            OR dst_entity LIKE '%/tmp/%'`
      )
      .run().changes;
  }

  const cursorCutoff = now - staleCursorDays * 86400000;
  const ghostMaxAgeMs = opts.deep ? 60000 : 3600000;
  const allCursors = db
    .prepare(`SELECT session_id, transcript_path, byte_offset, turn_count, goal, summary, updated_at FROM sessions`)
    .all();
  const delCursor = db.prepare(`DELETE FROM sessions WHERE session_id = ?`);
  for (const c of allCursors) {
    const missingFile = c.transcript_path && !fs.existsSync(c.transcript_path);
    const isEmptySubagentGhost =
      c.turn_count === 0 && !c.goal && !c.summary && now - c.updated_at > 60000;
    const isZeroByteGhost =
      (c.byte_offset || 0) === 0 &&
      !c.transcript_path &&
      !c.goal &&
      !c.summary &&
      now - c.updated_at > ghostMaxAgeMs;
    if (
      c.updated_at < cursorCutoff ||
      (missingFile && now - c.updated_at > 86400000) ||
      isEmptySubagentGhost ||
      isZeroByteGhost
    ) {
      delCursor.run(c.session_id);
      stats.purgedSessionCursors++;
      if (isEmptySubagentGhost || isZeroByteGhost) stats.purgedGhostSessions++;
    }
  }

  // 5. FTS5 segment optimization + WAL truncate + incremental vacuum
  try {
    db.exec(`INSERT INTO memories_fts(memories_fts) VALUES('optimize');`);
  } catch {
    // ignore
  }
  try {
    db.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
    db.exec(`PRAGMA incremental_vacuum(200);`);
  } catch {
    // ignore
  }

  setMeta(db, "last_gc_at", now);
  setMeta(db, "writes_since_gc", 0);
  return stats;
}

export function maybeAutoGc(db) {
  const cfg = loadConfig();
  const now = Date.now();
  const lastGc = Number(getMeta(db, "last_gc_at", "0"));
  const writes = Number(getMeta(db, "writes_since_gc", "0"));
  const intervalMs = (cfg.autoGcIntervalHours || 24) * 3600000;
  const writeLimit = cfg.autoGcWriteThreshold || 50;

  if (now - lastGc >= intervalMs || writes >= writeLimit) {
    return runGarbageCollection(db, { now });
  }
  return null;
}

export function auditMemories(db, { projectKey = "" } = {}) {
  const cfg = loadConfig();
  const now = Date.now();
  const dbSizeBytes = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0;
  const walSizeBytes = fs.existsSync(`${DB_PATH}-wal`) ? fs.statSync(`${DB_PATH}-wal`).size : 0;

  const whereProj = projectKey ? `AND project_key = ?` : "";
  const params = projectKey ? [projectKey] : [];

  const activeRows = db
    .prepare(
      `SELECT id, project_key, kind, title, content, salience, pinned, access_count, updated_at
       FROM memories WHERE status = 'active' ${whereProj}
       ORDER BY updated_at DESC`
    )
    .all(...params);

  const noiseCandidates = [];
  const lowRetention = [];
  for (const r of activeRows) {
    if (!r.pinned && NOISE_CONTENT_RX.test(`${r.title} ${r.content}`)) {
      noiseCandidates.push({ id: r.id, kind: r.kind, title: r.title });
    }
    const ret = computeRetentionValue(r, now, cfg);
    if (!r.pinned && r.kind !== "session" && r.kind !== "todo" && ret < 0.55) {
      lowRetention.push({
        id: r.id,
        kind: r.kind,
        retention: Number(ret.toFixed(3)),
        title: r.title,
      });
    }
  }

  const capSummary = db
    .prepare(
      `SELECT project_key,
              SUM(CASE WHEN kind NOT IN ('session','todo','rule','preference') AND pinned = 0 THEN 1 ELSE 0 END) AS core_active,
              SUM(CASE WHEN kind = 'session' THEN 1 ELSE 0 END) AS sessions_active,
              SUM(CASE WHEN kind = 'todo' THEN 1 ELSE 0 END) AS todos_active,
              SUM(CASE WHEN pinned = 1 OR kind IN ('rule','preference') THEN 1 ELSE 0 END) AS pinned_rules
       FROM memories
       WHERE status = 'active' ${whereProj}
       GROUP BY project_key
       ORDER BY (core_active + sessions_active + todos_active) DESC`
    )
    .all(...params)
    .map((p) => ({
      ...p,
      core_cap: `${p.core_active}/${cfg.maxCorePerProject}`,
      sessions_cap: `${p.sessions_active}/${cfg.maxSessionsPerProject}`,
      todos_cap: `${p.todos_active}/${cfg.maxTodosPerProject}`,
    }));

  const statusCounts = db
    .prepare(`SELECT status, COUNT(*) AS count FROM memories GROUP BY status`)
    .all();

  const lastGcAt = Number(getMeta(db, "last_gc_at", "0"));

  return {
    dbSizeKB: Number((dbSizeBytes / 1024).toFixed(1)),
    walSizeKB: Number((walSizeBytes / 1024).toFixed(1)),
    lastGcAt: lastGcAt ? new Date(lastGcAt).toISOString() : "never",
    writesSinceGc: Number(getMeta(db, "writes_since_gc", "0")),
    statusCounts,
    capSummary,
    noiseCandidates: noiseCandidates.slice(0, 15),
    lowRetention: lowRetention.slice(0, 15),
  };
}

export function getStats(db) {
  const total = db
    .prepare(`SELECT COUNT(*) AS c FROM memories WHERE status = 'active'`)
    .get().c;
  const archived = db
    .prepare(`SELECT COUNT(*) AS c FROM memories WHERE status != 'active'`)
    .get().c;
  const byAgent = db
    .prepare(
      `SELECT agent, COUNT(*) AS count FROM memories WHERE status = 'active' GROUP BY agent ORDER BY count DESC`
    )
    .all();
  const byKind = db
    .prepare(
      `SELECT kind, COUNT(*) AS count FROM memories WHERE status = 'active' GROUP BY kind ORDER BY count DESC`
    )
    .all();
  const projects = db
    .prepare(
      `SELECT p.project_key, p.name, p.last_agent, p.last_active_at, p.meta_json,
              (SELECT COUNT(*) FROM memories m WHERE m.project_key = p.project_key AND m.status = 'active') AS mem_count
       FROM projects p
       ORDER BY p.last_active_at DESC
       LIMIT 20`
    )
    .all();
  const sessionCount = db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get().c;
  const dbSizeKB = fs.existsSync(DB_PATH)
    ? Number((fs.statSync(DB_PATH).size / 1024).toFixed(1))
    : 0;
  const walSizeKB = fs.existsSync(`${DB_PATH}-wal`)
    ? Number((fs.statSync(`${DB_PATH}-wal`).size / 1024).toFixed(1))
    : 0;
  return {
    dbPath: DB_PATH,
    dbSizeKB,
    walSizeKB,
    totalMemories: total,
    archivedOrSuperseded: archived,
    totalSessions: sessionCount,
    byAgent,
    byKind,
    projects,
  };
}

export function pruneStaleMemories(db, opts = {}) {
  return runGarbageCollection(db, opts);
}

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}
