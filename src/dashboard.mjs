// omni-mem v2.0: On-demand self-contained dark-mode HTML Dashboard generator (zero HTTP daemon, zero open ports)
import fs from "node:fs";
import { auditMemories, getStats } from "./db.mjs";
import { DASHBOARD_PATH, ensureDataDirs, loadConfig } from "./paths.mjs";

function safeJsonEmbed(obj) {
  return JSON.stringify(obj).replace(/<\//g, "<\\/");
}

export function generateDashboard(db, outPath = DASHBOARD_PATH) {
  ensureDataDirs();
  const cfg = loadConfig();
  const stats = getStats(db);
  const audit = auditMemories(db);
  const memories = db
    .prepare(`
      SELECT id, project_key, kind, title, content, tags, agent, branch,
             salience, pinned, status, superseded_by, access_count,
             created_at, updated_at
      FROM memories
      ORDER BY updated_at DESC
      LIMIT 400
    `)
    .all();

  const sessions = db
    .prepare(`
      SELECT session_id, agent, project_key, turn_count, byte_offset, goal, updated_at
      FROM sessions
      ORDER BY updated_at DESC
      LIMIT 40
    `)
    .all();

  const payload = {
    generatedAt: new Date().toISOString(),
    config: {
      maxCorePerProject: cfg.maxCorePerProject,
      maxSessionsPerProject: cfg.maxSessionsPerProject,
      maxTodosPerProject: cfg.maxTodosPerProject,
      distillerEnabled: Boolean(cfg.distiller?.enabled),
    },
    stats,
    audit,
    memories,
    sessions,
  };

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Omni-Mem v2.0 — Cross-Agent Memory Inspector</title>
<style>
  :root {
    --bg: #0b0e14; --panel: #131823; --panel2: #192030; --border: #263147;
    --text: #e6edf7; --muted: #8b9bb4; --cyan: #38bdf8; --indigo: #818cf8;
    --purple: #c084fc; --green: #34d399; --amber: #fbbf24; --red: #f87171;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: var(--bg); color: var(--text); line-height: 1.45;
  }
  .wrap { max-width: 1240px; margin: 0 auto; padding: 24px 20px 60px; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 20px; border-bottom: 1px solid var(--border); padding-bottom: 16px; }
  h1 { margin: 0; font-size: 22px; background: linear-gradient(90deg, var(--cyan), var(--indigo), var(--purple)); -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
  .sub { color: var(--muted); font-size: 13px; margin-top: 2px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .kpi { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px; }
  .kpi .lbl { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  .kpi .val { font-size: 24px; font-weight: 700; margin-top: 4px; color: var(--text); }
  .kpi .hint { font-size: 11px; color: var(--muted); margin-top: 2px; }
  .section { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-bottom: 18px; }
  .section h2 { margin: 0 0 12px; font-size: 14px; text-transform: uppercase; letter-spacing: .05em; color: var(--cyan); }
  .caps { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; }
  .cap-card { background: var(--panel2); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
  .cap-title { font-size: 13px; font-weight: 600; margin-bottom: 6px; word-break: break-all; }
  .bar-row { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--muted); margin: 4px 0; }
  .bar { flex: 1; height: 6px; background: #0d111a; border-radius: 4px; overflow: hidden; }
  .bar > i { display: block; height: 100%; background: linear-gradient(90deg, var(--cyan), var(--indigo)); }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
  input, select {
    background: var(--panel2); color: var(--text); border: 1px solid var(--border);
    border-radius: 8px; padding: 8px 11px; font-size: 13px; outline: none;
  }
  input { flex: 1; min-width: 220px; }
  input:focus, select:focus { border-color: var(--cyan); }
  .list { display: flex; flex-direction: column; gap: 10px; }
  .card { background: var(--panel2); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
  .card.archived { opacity: .62; }
  .card.superseded { opacity: .72; border-style: dashed; }
  .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 6px; font-size: 11px; }
  .pill { padding: 2px 7px; border-radius: 999px; font-weight: 600; border: 1px solid var(--border); background: #0e131e; }
  .k-rule, .k-preference { color: var(--purple); border-color: #6b21a8; }
  .k-todo { color: var(--amber); border-color: #92400e; }
  .k-bugfix { color: var(--red); border-color: #991b1b; }
  .k-decision, .k-architecture { color: var(--cyan); border-color: #075985; }
  .k-session { color: var(--green); border-color: #065f46; }
  .title { font-weight: 600; font-size: 14px; margin-bottom: 4px; }
  .content { font-size: 13px; color: #cbd5e1; white-space: pre-wrap; word-break: break-word; }
  .tags { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 5px; }
  .tag { font-size: 11px; color: var(--muted); background: #0e131e; padding: 1px 6px; border-radius: 5px; }
  .empty { color: var(--muted); text-align: center; padding: 28px; font-size: 13px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Omni-Mem v2.0 — Cross-Agent Memory</h1>
      <div class="sub" id="subline"></div>
    </div>
    <div class="sub">Zero Daemon · SQLite WAL + FTS5 · Antigravity + Claude Code + Codex</div>
  </header>
  <div class="kpis" id="kpis"></div>
  <div class="section">
    <h2>Ocupação dos Hard Caps por Projeto (Crescimento O(1))</h2>
    <div class="caps" id="caps"></div>
  </div>
  <div class="section">
    <h2>Memórias &amp; Timeline Cross-Agent</h2>
    <div class="controls">
      <input id="q" type="search" placeholder="Filtrar por texto, arquivo, tag ou #id..." />
      <select id="fStatus">
        <option value="active">Ativas</option>
        <option value="all">Todas</option>
        <option value="superseded">Superseded</option>
        <option value="archived">Arquivadas</option>
      </select>
      <select id="fAgent"><option value="all">Todos Agentes</option></select>
      <select id="fKind"><option value="all">Todos Tipos</option></select>
      <select id="fProj"><option value="all">Todos Projetos</option></select>
    </div>
    <div class="list" id="list"></div>
  </div>
</div>
<script>
const DATA = ${safeJsonEmbed(payload)};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;","'":"&#39;" }[c]));
const fmtDate = (ms) => new Date(ms).toLocaleString("pt-BR");

document.getElementById("subline").textContent =
  "DB: " + DATA.stats.dbPath + " · Gerado em " + fmtDate(Date.parse(DATA.generatedAt));

const openTodos = DATA.memories.filter(m => m.status === "active" && m.kind === "todo").length;
const kpis = [
  ["Ativas", DATA.stats.totalMemories, DATA.stats.archivedOrSuperseded + " arquivadas/superseded"],
  ["Pendências (todo)", openTodos, "Auto-fechamento ativo"],
  ["Banco / WAL", DATA.stats.dbSizeKB + " KB", "WAL: " + DATA.stats.walSizeKB + " KB"],
  ["Sessões", DATA.stats.totalSessions, "Antigravity + Claude + Codex"],
  ["Último Auto-GC", DATA.audit.lastGcAt === "never" ? "Nunca" : fmtDate(Date.parse(DATA.audit.lastGcAt)).split(",")[1] || DATA.audit.lastGcAt, "Writes desde GC: " + DATA.audit.writesSinceGc],
  ["LLM Distiller", DATA.config.distillerEnabled ? "ON" : "Standby", "Opt-in em config.json"],
];
document.getElementById("kpis").innerHTML = kpis.map(([l,v,h]) =>
  '<div class="kpi"><div class="lbl">'+esc(l)+'</div><div class="val">'+esc(v)+'</div><div class="hint">'+esc(h)+'</div></div>'
).join("");

document.getElementById("caps").innerHTML = DATA.audit.capSummary.map(c => {
  const corePct = Math.min(100, Math.round((c.core_active / DATA.config.maxCorePerProject) * 100));
  const sessPct = Math.min(100, Math.round((c.sessions_active / DATA.config.maxSessionsPerProject) * 100));
  return '<div class="cap-card"><div class="cap-title">'+esc(c.project_key)+'</div>' +
    '<div class="bar-row"><span style="width:60px">Core</span><div class="bar"><i style="width:'+corePct+'%"></i></div><span>'+esc(c.core_cap)+'</span></div>' +
    '<div class="bar-row"><span style="width:60px">Sessões</span><div class="bar"><i style="width:'+sessPct+'%"></i></div><span>'+esc(c.sessions_cap)+'</span></div>' +
    '<div class="bar-row"><span style="width:60px">Todos/Pin</span><span>'+c.todos_active+' pendências · '+c.pinned_rules+' pinadas</span></div></div>';
}).join("") || '<div class="empty">Nenhum projeto registrado.</div>';

const fillSel = (id, vals) => {
  const el = document.getElementById(id);
  for (const v of Array.from(new Set(vals)).sort()) {
    const o = document.createElement("option"); o.value = v; o.textContent = v; el.appendChild(o);
  }
};
fillSel("fAgent", DATA.memories.map(m => m.agent));
fillSel("fKind", DATA.memories.map(m => m.kind));
fillSel("fProj", DATA.memories.map(m => m.project_key));

function render() {
  const q = document.getElementById("q").value.trim().toLowerCase();
  const st = document.getElementById("fStatus").value;
  const ag = document.getElementById("fAgent").value;
  const kd = document.getElementById("fKind").value;
  const pr = document.getElementById("fProj").value;
  const rows = DATA.memories.filter(m => {
    if (st !== "all" && m.status !== st) return false;
    if (ag !== "all" && m.agent !== ag) return false;
    if (kd !== "all" && m.kind !== kd) return false;
    if (pr !== "all" && m.project_key !== pr) return false;
    if (q && !(("#"+m.id+" "+m.title+" "+m.content+" "+m.tags+" "+m.project_key+" "+m.branch).toLowerCase().includes(q))) return false;
    return true;
  });
  document.getElementById("list").innerHTML = rows.length ? rows.map(m => {
    const tags = (m.tags || "").split(",").map(t => t.trim()).filter(Boolean);
    return '<div class="card '+esc(m.status)+'">' +
      '<div class="meta">' +
        '<span class="pill k-'+esc(m.kind)+'">#'+m.id+' '+esc(m.kind.toUpperCase())+'</span>' +
        '<span class="pill">'+esc(m.agent)+'</span>' +
        (m.branch ? '<span class="pill">@'+esc(m.branch)+'</span>' : '') +
        (m.pinned ? '<span class="pill" style="color:var(--amber)">PINNED</span>' : '') +
        (m.superseded_by ? '<span class="pill" style="color:var(--amber)">→ #'+m.superseded_by+'</span>' : '') +
        '<span style="color:var(--muted)">'+esc(m.project_key)+'</span>' +
        '<span style="margin-left:auto;color:var(--muted)">acessos: '+m.access_count+' · '+esc(fmtDate(m.updated_at))+'</span>' +
      '</div>' +
      '<div class="title">'+esc(m.title)+'</div>' +
      '<div class="content">'+esc(m.content)+'</div>' +
      (tags.length ? '<div class="tags">'+tags.map(t => '<span class="tag">'+esc(t)+'</span>').join("")+'</div>' : '') +
    '</div>';
  }).join("") : '<div class="empty">Nenhuma memória corresponde aos filtros.</div>';
}
for (const id of ["q","fStatus","fAgent","fKind","fProj"]) {
  document.getElementById(id).addEventListener("input", render);
  document.getElementById(id).addEventListener("change", render);
}
render();
</script>
</body>
</html>`;

  fs.writeFileSync(outPath, html, "utf8");
  return { path: outPath, memoriesExported: memories.length, sizeKB: Number((Buffer.byteLength(html, "utf8") / 1024).toFixed(1)) };
}
