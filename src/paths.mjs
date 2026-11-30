// omni-mem v2.0: Canonical Windows/POSIX path, zero-subprocess Git branch reader & config loader
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOME_DIR = os.homedir();
export const DATA_DIR = process.env.OMNI_MEM_DIR || path.join(HOME_DIR, ".omni-mem");
export const DB_PATH = path.join(DATA_DIR, "memory.db");
export const CONFIG_PATH = path.join(DATA_DIR, "config.json");
export const DASHBOARD_PATH = path.join(DATA_DIR, "dashboard.html");
export const LOG_DIR = path.join(DATA_DIR, "logs");
export const GLOBAL_PROJECT_KEY = "__global__";

export function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

export function normalizeFsPath(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return "";
  let p = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!p) return "";
  p = p.replace(/^(\\\\\?\\|\/\/\?\/)/, "");
  if (/^file:\/\//i.test(p)) {
    try {
      p = decodeURIComponent(p.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, ""));
    } catch {
      p = p.replace(/^file:\/\/\//i, "");
    }
  }
  const msys = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  if (msys) {
    p = `${msys[1].toUpperCase()}:/${msys[2]}`;
  }
  p = p.replace(/\\/g, "/");
  if (/^[a-z]:\//.test(p)) {
    p = p[0].toUpperCase() + p.slice(1);
  }
  if (p.length > 3) {
    p = p.replace(/\/+$/, "");
  }
  return p;
}

export function findGitRoot(startDir) {
  const norm = normalizeFsPath(startDir);
  if (!norm) return "";
  let cur = path.resolve(norm);
  for (let depth = 0; depth < 12; depth++) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) {
        return normalizeFsPath(cur);
      }
    } catch {
      break;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return "";
}

function resolveGitDir(rootDir) {
  if (!rootDir) return "";
  try {
    const gitEntry = path.join(rootDir, ".git");
    if (!fs.existsSync(gitEntry)) return "";
    const st = fs.statSync(gitEntry);
    if (st.isDirectory()) return gitEntry;
    if (st.isFile()) {
      const ref = fs.readFileSync(gitEntry, "utf8");
      const m = /gitdir:\s*(.+)/i.exec(ref);
      if (m) return path.resolve(rootDir, m[1].trim());
    }
  } catch {
    // ignore
  }
  return "";
}

export function readGitRemote(rootDir) {
  const gitDir = resolveGitDir(rootDir);
  if (!gitDir) return "";
  try {
    let cfgPath = path.join(gitDir, "config");
    if (!fs.existsSync(cfgPath)) {
      cfgPath = path.join(path.dirname(path.dirname(gitDir)), "config");
    }
    if (!fs.existsSync(cfgPath)) return "";
    const txt = fs.readFileSync(cfgPath, "utf8");
    const m = /\[remote\s+"origin"\][\s\S]*?\burl\s*=\s*(.+)/i.exec(txt);
    return m ? m[1].trim() : "";
  } catch {
    return "";
  }
}

// Zero-subprocess .git/HEAD reader (~0.2ms)
export function readGitHead(rootDir) {
  const gitDir = resolveGitDir(rootDir);
  if (!gitDir) return { branch: "", headSha: "" };
  try {
    const headPath = path.join(gitDir, "HEAD");
    if (!fs.existsSync(headPath)) return { branch: "", headSha: "" };
    const raw = fs.readFileSync(headPath, "utf8").trim();
    if (raw.startsWith("ref:")) {
      const refName = raw.slice(4).trim();
      const branch = refName.replace(/^refs\/heads\//, "");
      let headSha = "";
      const refFile = path.join(gitDir, refName);
      if (fs.existsSync(refFile)) {
        headSha = fs.readFileSync(refFile, "utf8").trim().slice(0, 7);
      } else {
        const packed = path.join(gitDir, "packed-refs");
        if (fs.existsSync(packed)) {
          const lines = fs.readFileSync(packed, "utf8").split(/\r?\n/);
          for (const line of lines) {
            if (line.endsWith(` ${refName}`)) {
              headSha = line.slice(0, 7);
              break;
            }
          }
        }
      }
      return { branch, headSha };
    }
    if (/^[0-9a-f]{7,40}$/i.test(raw)) {
      return { branch: "detached", headSha: raw.slice(0, 7) };
    }
  } catch {
    // ignore
  }
  return { branch: "", headSha: "" };
}

export function resolveProject(cwdOrPaths) {
  let raw = "";
  if (Array.isArray(cwdOrPaths)) {
    raw = cwdOrPaths.find((x) => typeof x === "string" && x.trim()) || "";
  } else if (typeof cwdOrPaths === "string") {
    raw = cwdOrPaths;
  }
  const norm = normalizeFsPath(raw);
  if (!norm) {
    return {
      projectKey: GLOBAL_PROJECT_KEY,
      name: "Global",
      rootPath: "",
      gitRemote: "",
      branch: "",
      headSha: "",
    };
  }
  const homeNorm = normalizeFsPath(HOME_DIR).toLowerCase();
  const low = norm.toLowerCase();
  if (
    low === homeNorm ||
    low.endsWith("/windows/system32") ||
    low.includes("/.claude-mem") ||
    low.includes("/appdata/local/temp")
  ) {
    return {
      projectKey: GLOBAL_PROJECT_KEY,
      name: "Global",
      rootPath: norm,
      gitRemote: "",
      branch: "",
      headSha: "",
    };
  }
  const gitRoot = findGitRoot(norm);
  const rootPath = gitRoot || norm;
  const gitRemote = gitRoot ? readGitRemote(gitRoot) : "";
  const { branch, headSha } = gitRoot ? readGitHead(gitRoot) : { branch: "", headSha: "" };
  const baseName = path.posix.basename(rootPath) || rootPath;
  return {
    projectKey: rootPath.toLowerCase(),
    name: baseName,
    rootPath,
    gitRemote,
    branch,
    headSha,
  };
}

export function normalizeRelativeFile(filePath, projectRoot) {
  const norm = normalizeFsPath(filePath);
  if (!norm) return "";
  if (projectRoot) {
    const rootLow = normalizeFsPath(projectRoot).toLowerCase() + "/";
    if (norm.toLowerCase().startsWith(rootLow)) {
      return norm.slice(rootLow.length);
    }
  }
  return norm;
}

export function loadConfig() {
  const defaults = {
    sessionStartMaxChars: 3400,
    jitRecallMaxChars: 1400,
    maxSessionStartMemories: 14,
    maxJitRecallMemories: 4,
    jitMinScore: 0.42,
    autoSyncAgentsMd: false,
    // Anti-snowball & Auto-GC parameters
    maxCorePerProject: 80,
    maxSessionsPerProject: 12,
    maxTodosPerProject: 8,
    maxPerFileBugfixes: 3,
    sessionTtlDays: 14,
    todoTtlDays: 7,
    unaccessedTtlDays: 45,
    purgeAfterDays: 60,
    staleCursorDays: 45,
    autoGcIntervalHours: 24,
    autoGcWriteThreshold: 50,
    // Optional detached LLM distiller (off by default, zero lock-in)
    distiller: {
      enabled: false,
      provider: "openai", // "openai" (works with Ollama/OpenAI/OpenRouter) | "anthropic"
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "",
      apiKeyEnv: "",
      model: "qwen2.5-coder:7b",
      minRawMemories: 6,
      cooldownMinutes: 60,
      timeoutMs: 25000,
    },
    halfLifeDays: {
      rule: 365,
      preference: 365,
      architecture: 180,
      decision: 180,
      bugfix: 90,
      fact: 60,
      todo: 7,
      session: 10,
    },
  };
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const user = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      return {
        ...defaults,
        ...user,
        distiller: { ...defaults.distiller, ...(user.distiller || {}) },
        halfLifeDays: { ...defaults.halfLifeDays, ...(user.halfLifeDays || {}) },
      };
    }
  } catch {
    // ignore malformed config
  }
  return defaults;
}

export function logError(scope, err) {
  try {
    ensureDataDirs();
    const logPath = path.join(LOG_DIR, "hook.log");
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > 524288) {
        fs.renameSync(logPath, `${logPath}.1`);
      }
    } catch {
      // ignore
    }
    const line = `[${new Date().toISOString()}] [${scope}] ${err?.stack || err?.message || String(err)}\n`;
    fs.appendFileSync(logPath, line, "utf8");
  } catch {
    // never crash hook on logging failure
  }
}
