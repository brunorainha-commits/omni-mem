// omni-mem v2.1: High-signal structural memory extractor
// Bold-safe parsing + inline user rules + clean error->fix + precision Open Loops (todo) + smart rolling handoff
import { resolveMatchingTodos, saveMemory, upsertProject } from "./db.mjs";
import { extractDiagnosticError } from "./parsers.mjs";
import { GLOBAL_PROJECT_KEY } from "./paths.mjs";
import { cleanText } from "./redact.mjs";

// User directive / correction / preference patterns (PT-BR + EN)
const USER_RULE_PATTERNS = [
  /\b(?:sempre|nunca|jamais)\s+(?:use|usar|fa[çc]a|fazer|responda|responder|rode|rodar|execute|executar|mantenha|manter|salve|salvar|escreva|escrever|evite|evitar|coloque|colocar|trabalhe|prefira)\b/i,
  /\b(?:lembr[ea](?:-se)?(?:\s+sempre)?|anot[ae](?:\s+a[ií])?|guard[ae](?:\s+isso)?|registr[ae])\s+(?:que|isso|:)/i,
  /\b(?:a partir de agora|daqui pra frente|regra(?:\s+fixa|\s+nova)?\s*:|prefer[eê]ncia\s*:)/i,
  /\b(?:n[aã]o\s+(?:quero|gosto|use|fa[çc]a|crie|mexa|edite|rode|reinicie|restart|apague|delete|altere|modifique|toque))\b/i,
  /\b(?:use|usar|troque|trocar|mude|mudar)\s+\S+\s+(?:em vez de|ao inv[eé]s de|instead of)\b/i,
  /\b(?:prefiro|eu prefiro)\s+(?:que|usar|rodar|trabalhar|fazer)/i,
  /\b(?:always|never|from now on|remember that|note that|don'?t ever|stop doing|my preference is|rule:)\b/i,
];

const GLOBAL_PREF_HINTS =
  /\b(portugu[eê]s|idioma|tom|estilo|respostas?|sempre respond|nunca use|meu nome|minha m[aá]quina|windows|powershell|node|python|claude|codex|antigravity|todos os projetos|global)\b/i;

// Only explicit durable rules/preferences are pinned immortal; turn-scoped directives remain unpinned
const DURABLE_PIN_RX =
  /\b(?:sempre|nunca|jamais|a partir de agora|daqui pra frente|regra(?:\s+fixa|\s+nova)?\s*:|prefer[eê]ncia\s*:|lembr[ea](?:-se)?|anot[ae]|guard[ae]|registr[ae]|always|never|from now on|remember that|my preference is|rule:)\b/i;

const TEMPORARY_TURN_DIRECTIVE_RX =
  /\b(?:at[eé]\s+concluirmos|depois\s+testamos|por\s+enquanto|nesta\s+etapa|neste\s+turno|desta\s+vez|agora\s+n[aã]o\s+quero|pode\s+executar|autorizo\s+o(?:s)?|hoje\s+est[aá]|neste\s+momento|s[oó]\s+agora)\b/i;

const REFUSAL_RX =
  /^(?:desculpe,\s*mas|n[aã]o posso (?:atender|ajudar|fornecer)|i(?:'m| am) sorry,?\s*(?:but )?i can(?:not|'t)|sorry,?\s*i can(?:not|'t)|mesmo com autoriza[çc][aã]o declarada)/i;

const DECISION_SIGNALS = [
  /\b(causa raiz|root cause|diagn[oó]stico|descoberta|confirmad[oa]|verificad[oa]|solu[cç][aã]o|arquitetura|decis[aã]o|aprovado|migrad[oa]|configurad[oa]|substitu[ií]d[oa]|corrigid[oa]|resolvid[oa]|implementad[oa]|desabilitad[oa]|ativad[oa]|aplicad[oa])\b/i,
  /\b(fixed|resolved|root cause|migrated to|switched to|configured|implemented|workaround|gotcha|caveat|important:|breaking change|schema requires|must use)\b/i,
];

const BUGFIX_SIGNALS = [
  /\b(erro|error|falhou|failed|quebrou|broke|bug|crash|exception|timeout|401|403|404|500|exit code|rejeit|denied|conflict|invalid|corrigi|fixed|patch|workaround|causa raiz|root cause|bloqueou|spam)\b/i,
];

// Open loops / blockers / pending next steps (PT-BR + EN)
const TODO_SIGNALS = [
  /\b(?:falta\s+(?:testar|validar|subir|aplicar|implementar|ajustar|configurar|corrigir|aprovar|publicar)|pendente(?:\s*:|\s+de\s+)|pr[oó]ximo passo\s*:|bloqueado\s+por|ainda\s+n[aã]o\s+(?:est[aá]\s+pronto|foi\s+(?:testado|publicado|aplicado|agendado)|subiu)|aguardando\s+(?:aprova[çc][aã]o|valida[çc][aã]o|confirm|deploy)|human_approved:\s*false)\b/i,
  /\b(?:todo:|pending:|blocked by|next step:|not ready for deploy|still needs|left to do|awaiting approval)\b/i,
];

const CLOSURE_SIGNALS = [
  /\b(?:corrigid[oa]|resolvid[oa]|aprovad[oa]|publicad[oa]|deploy conclu[ií]do|pronto para deploy|aplicad[oa] na vps|verificado com sucesso|all_passed|100% aprovado|fixed|resolved|deployed|verified|completed)\b/i,
];

const NOISE_OPENER =
  /^(claro|certo|beleza|ok|sim|n[aã]o|entendi|perfeito|obrigado|valeu|oi|ol[aá]|eai|e a[ií]|bom dia|boa tarde|boa noite|sure|okay|got it|thanks|hello|hi|hey|posso ajudar|quer que eu|se quiser|qual prefere|avise se|stashed|manda bala|continue)\b/i;

// Ephemeral in-flight progress / subagent / hypothetical doc examples (does NOT block bold conclusions!)
const EPHEMERAL_OR_NOISE_RX =
  /(^aguardando\b|aguardando (?:o fim|a conclus[aã]o|diagn[oó]stico)|estou re-renderizando .* agora|validando os `?24`? frames.*para te entregar|em andamento|rodando agora|still running|currently running|waiting for .* to finish|enviad[oa] ao (?:caller|agente (?:pai|principal))|sent to parent agent|agente pai|via `send_message`|se voc[eê] quiser|podemos escrever um script|quer que eu monte|qual [eé] o golpe|v[aã]o para `archived`|ex:\s*`|^\s*`[a-z_]+`,\s*`[a-z_]+`|^\s*`?\d[\d.,]*\s*(?:gb|mb|kb|tb)`?\s*[—\-:])/i;

const TRIVIAL_ERROR_RX =
  /(Atomic edit aborted|Failed \(retry all intended edits|No edits were applied|target text not found|hunk failed|cannot kill task|Command output:\s*False\b|No output from the command|File "<string>", line \d+|\[eval\]:\d+|No linha:\d+ caractere:\d+|Invalid or unexpected token|MissingTypename|ParserError|^Command exited with code \d+)/i;

const META_TODO_NOISE_RX =
  /(\*"[^"]+"\*\*?|captura bloqueios|auto-resol|detecta\s+|ex:\s*`|vitrine da bio|ambos produzidos|b-roll in[eé]dito|está usando o omni-mem pela metade|(?:chegou\s+a|status\s+(?:de|ficou|est[aá]\s+em)|mudou\s+para|exibe|mostra)\s+["'“”]?aguardando\s+aprova[çc][aã]o|cadastro\s+de\s+teste.*aguardando\s+aprova)/i;

const NON_CODE_FIX_TARGET_RX =
  /(?:^|\/)(?:handoff\.md|readme\.md|agents\.md|claude\.md|gemini\.md|tmp\/|temp\/|scratch\/|output\/|dist\/|build\/)|\.(?:md|txt|log|bak|meta\.json)$/i;

function splitSentencesOrBullets(text) {
  if (!text) return [];
  const rawLines = text
    .replace(/```[\s\S]*?```/g, " [code] ")
    .split(/\n+/)
    .map((l) =>
      l
        .replace(/^[\s>*#\-\d.)]+/, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\*\*/g, "")
        .trim()
    )
    .filter((l) => l.length >= 18 && l.length <= 420);

  const items = [];
  for (const line of rawLines) {
    if (line.startsWith("|") || /^[:\-| ]+$/.test(line)) continue;
    if (REFUSAL_RX.test(line)) continue;
    if (line.endsWith("?") && !/\b(sempre|nunca|lembra|remember|always|never)\b/i.test(line)) continue;
    items.push(line);
  }
  return items;
}

function extractInlineTags(text) {
  const tags = new Set();
  const files = text.match(/\b[A-Za-z0-9_\-]+\.(?:mjs|cjs|js|ts|tsx|py|json|toml|md|sql|db|sh|ps1|exe|yaml|yml|env|html|css)\b/gi) || [];
  for (const f of files.slice(0, 6)) tags.add(f.toLowerCase());
  const ticks = text.match(/`([A-Za-z0-9_.\-/:]{3,36})`/g) || [];
  for (const t of ticks.slice(0, 6)) {
    tags.add(t.slice(1, -1));
  }
  return Array.from(tags).slice(0, 8);
}

export function extractInlineUserMemories(
  db,
  { prompt, projectKey, branch = "", agent, sessionId, timestamp = 0 }
) {
  const cleaned = cleanText(prompt, 1200);
  if (!cleaned || cleaned.length < 16) return [];
  const saved = [];

  const chunks = cleaned
    .split(/(?:\n+|(?<=[.!])\s+)/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 16 && s.length <= 360);

  for (const chunk of chunks) {
    if (chunk.endsWith("?")) continue;
    if (NOISE_OPENER.test(chunk) && chunk.length < 40) continue;
    const matched = USER_RULE_PATTERNS.some((rx) => rx.test(chunk));
    if (!matched) continue;

    const isGlobal = GLOBAL_PREF_HINTS.test(chunk);
    const isTemporary = TEMPORARY_TURN_DIRECTIVE_RX.test(chunk);
    const shouldPin = DURABLE_PIN_RX.test(chunk) && !isTemporary;
    const kind =
      shouldPin && /\b(regra|rule|nunca|never|sempre|always|proibido|obrigat[oó]rio)\b/i.test(chunk)
        ? "rule"
        : "preference";
    const targetProject = isGlobal ? GLOBAL_PROJECT_KEY : projectKey || GLOBAL_PROJECT_KEY;
    const title = cleanText(chunk, 96);
    const res = saveMemory(db, {
      projectKey: targetProject,
      kind,
      title,
      content: chunk,
      tags: extractInlineTags(chunk),
      agent,
      sessionId,
      branch,
      salience: shouldPin ? 0.96 : 0.86,
      pinned: shouldPin ? 1 : 0,
      timestamp: timestamp || Date.now(),
    });
    if (res.action !== "skipped") saved.push({ ...res, kind, title });
  }
  return saved;
}

function cleanUserGoal(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = cleanText(raw, 220).replace(/\n+/g, " ");
  // Strip plugin mention links like [@Cook](plugin://...) and conversational greetings
  s = s
    .replace(/\[@[^\]]+\]\([^)]+\)\s*/g, "")
    .replace(/^(?:(?:eai|eae|fala|oi|ol[aá]|bom dia|boa tarde|boa noite)\s+)?(?:@?cook[,:\s!?-]*)+/i, "")
    .trim();
  // If prompt has prose + trailing Drive/file URL, trim standalone URL noise
  const withoutUrls = s.replace(/https?:\/\/\S+/gi, "").replace(/\s+/g, " ").trim();
  if (withoutUrls.length >= 16) s = withoutUrls;
  return s.slice(0, 160).trim();
}

export function isWeakGoal(goal) {
  if (!goal || typeof goal !== "string") return true;
  const g = cleanUserGoal(goal);
  if (g.length < 18) return true;
  if (/^https?:\/\/\S+$/i.test(g)) return true;
  if (NOISE_OPENER.test(g) && g.length < 42) return true;
  if (
    /^(?:analise onde paramos|onde paramos|o que precisa|como est[aá]|vamos testar|nova ativa[çc][aã]o|pode implementar|pode subir|pode incluir|pode continuar|ativado no codex)\b/i.test(
      g
    )
  ) {
    return true;
  }
  if (g.endsWith("?") && g.length < 32) return true;
  return false;
}

function summarizeGoal(userMessages) {
  for (const msg of userMessages) {
    const clean = cleanUserGoal(msg);
    if (clean && !isWeakGoal(clean)) {
      return clean;
    }
  }
  for (const msg of userMessages) {
    const clean = cleanUserGoal(msg);
    if (clean.length >= 12 && !NOISE_OPENER.test(clean)) {
      return clean;
    }
  }
  return "";
}

function summarizeOutcome(assistantMessages) {
  for (let i = assistantMessages.length - 1; i >= 0; i--) {
    const lines = splitSentencesOrBullets(assistantMessages[i]);
    for (const l of lines) {
      if (l.length >= 24 && !NOISE_OPENER.test(l) && !EPHEMERAL_OR_NOISE_RX.test(l) && !REFUSAL_RX.test(l)) {
        return cleanText(l, 220);
      }
    }
  }
  return "";
}

export function harvestEventsIntoDb(
  db,
  {
    events,
    project,
    agent,
    sessionId,
    priorState = null,
    timestamp = 0,
  }
) {
  if (!events || events.isGuardianOrInternal) {
    return { saved: 0, todosClosed: 0, sessionUpdated: false, details: [] };
  }

  const ts = timestamp || events.lastTimestamp || Date.now();
  const projectKey = project?.projectKey || GLOBAL_PROJECT_KEY;
  const branch = project?.branch || "";
  upsertProject(db, project, agent);

  let savedCount = 0;
  let todosClosed = 0;
  const details = [];

  // 1. User inline rules / preferences / corrections
  for (const umsg of events.userMessages) {
    const inline = extractInlineUserMemories(db, {
      prompt: umsg,
      projectKey,
      branch,
      agent,
      sessionId,
      timestamp: ts,
    });
    savedCount += inline.length;
    details.push(...inline);
  }

  // 2. High-signal technical decisions, bugfixes, and open loops (todo) from assistant messages
  const extractedCandidates = [];
  const todoCandidates = [];
  const closureLines = [];

  for (const amsg of events.assistantMessages) {
    const lines = splitSentencesOrBullets(amsg);
    for (const line of lines) {
      if (NOISE_OPENER.test(line)) continue;
      if (EPHEMERAL_OR_NOISE_RX.test(line)) continue;
      // Skip bare API signature bullets (e.g. "`foo(...)`: ...")
      if (/^`[^`]+`\([^)]*\):\s*/.test(line)) continue;

      const hasConcreteAnchor =
        /\b[A-Za-z0-9_\-]+\.(?:mjs|cjs|js|ts|tsx|py|json|toml|md|sql|db|exe|sh)\b|https?:\/\/|localhost:\d+|@[a-z0-9._-]+|\b(?:MCP|SQLite|FTS5|WAL|OAuth|Hook|SessionStart|PreInvocation|Codex|Claude|Antigravity|Whisper|ffmpeg|DaVinci|VPS|TikTok|YouTube|Wix|Onda\s*\d|Bundle\s*[\d.]+)\b/i.test(
          line
        );

      // 2a. Open loop / blocker detection (skip meta documentation examples)
      if (
        TODO_SIGNALS.some((rx) => rx.test(line)) &&
        !META_TODO_NOISE_RX.test(line) &&
        hasConcreteAnchor &&
        line.length >= 30
      ) {
        todoCandidates.push(line);
        continue;
      }

      // Track closure statements to auto-resolve older todos
      if (CLOSURE_SIGNALS.some((rx) => rx.test(line))) {
        closureLines.push(line);
      }

      const hasDecision = DECISION_SIGNALS.some((rx) => rx.test(line));
      const hasBugfix = BUGFIX_SIGNALS.some((rx) => rx.test(line));

      if ((hasDecision || hasBugfix) && hasConcreteAnchor && line.length >= 40) {
        const kind =
          hasBugfix && !/\b(arquitetura|architecture|decis[aã]o|aprovado)\b/i.test(line)
            ? "bugfix"
            : "decision";
        extractedCandidates.push({
          kind,
          line,
          score: (hasDecision ? 2 : 0) + (hasBugfix ? 2 : 0) + (line.length > 80 ? 1 : 0),
        });
      }
    }
  }

  // Save top 2 core technical conclusions per delta
  extractedCandidates.sort((a, b) => b.score - a.score || b.line.length - a.line.length);
  for (const cand of extractedCandidates.slice(0, 2)) {
    const tags = [
      ...extractInlineTags(cand.line),
      ...events.filesModified.slice(0, 4),
    ];
    const res = saveMemory(db, {
      projectKey,
      kind: cand.kind,
      title: cleanText(cand.line, 100),
      content: cleanText(cand.line, 420),
      tags,
      entities: events.filesModified.slice(0, 8),
      agent,
      sessionId,
      branch,
      salience: cand.kind === "bugfix" ? 0.84 : 0.82,
      timestamp: ts,
    });
    if (res.action === "inserted" || res.action === "merged") {
      savedCount++;
      details.push({ ...res, kind: cand.kind });
      // Auto-resolve any open todo matching this new fix/decision
      const closed = resolveMatchingTodos(db, {
        projectKey,
        text: cand.line,
        entities: [...events.filesModified, ...tags],
        resolvedById: res.id,
        timestamp: ts,
      });
      todosClosed += closed.length;
    }
  }

  // Also resolve matching open todos from explicit closure lines
  for (const cl of closureLines.slice(0, 3)) {
    const closed = resolveMatchingTodos(db, {
      projectKey,
      text: cl,
      entities: [...events.filesModified, ...extractInlineTags(cl)],
      resolvedById: null,
      timestamp: ts,
      explicitClosure: true,
    });
    todosClosed += closed.length;
  }

  // Save up to 2 concrete open loops (todos) per delta
  for (const tline of todoCandidates.slice(0, 2)) {
    const tags = [...extractInlineTags(tline), ...events.filesModified.slice(0, 3)];
    const res = saveMemory(db, {
      projectKey,
      kind: "todo",
      title: cleanText(tline, 100),
      content: cleanText(tline, 360),
      tags,
      entities: events.filesModified.slice(0, 6),
      agent,
      sessionId,
      branch,
      salience: 0.88,
      timestamp: ts,
    });
    if (res.action === "inserted" || res.action === "merged") {
      savedCount++;
      details.push({ ...res, kind: "todo" });
    }
  }

  // 3. Error -> File Modification -> Resolution bugfix pairing
  const allErrors = Array.from(
    new Set([...(priorState?.errorsSeen || []), ...events.errors])
  ).slice(-10);
  const allFiles = Array.from(
    new Set([...(priorState?.filesTouched || []), ...events.filesModified])
  ).slice(-20);
  const allCommands = Array.from(
    new Set([...(priorState?.commands || []), ...events.commands])
  ).slice(-12);

  const rawMeaningfulError = events.errors
    .map((e) => extractDiagnosticError(e) || e)
    .find((e) => e.length >= 24 && !TRIVIAL_ERROR_RX.test(e));
  const codeFilesModified = events.filesModified.filter((f) => !NON_CODE_FIX_TARGET_RX.test(f));

  if (rawMeaningfulError && codeFilesModified.length > 0) {
    const errSummary = rawMeaningfulError.replace(/\s+/g, " ").slice(0, 150);
    const filesStr = codeFilesModified.slice(0, 5).join(", ");
    const outcome = summarizeOutcome(events.assistantMessages);
    const content = `Erro observado: ${errSummary} | Arquivos alterados: ${filesStr}${outcome ? ` | Desfecho: ${outcome}` : ""}`;
    const res = saveMemory(db, {
      projectKey,
      kind: "bugfix",
      title: `Fix (${codeFilesModified[0]}): ${errSummary.slice(0, 70)}`,
      content,
      tags: [...codeFilesModified.slice(0, 5), "error-fix"],
      entities: codeFilesModified.slice(0, 6),
      agent,
      sessionId,
      branch,
      salience: 0.85,
      timestamp: ts,
    });
    if (res.action === "inserted" || res.action === "merged") {
      savedCount++;
      details.push({ ...res, kind: "bugfix" });
    }
  }

  // 4. Rolling Cross-Agent Session Handoff Digest (1 row per session_id)
  const freshGoal = summarizeGoal(events.userMessages);
  const priorGoal = priorState?.goal ? cleanUserGoal(priorState.goal) : "";
  const goal =
    priorGoal && !isWeakGoal(priorGoal)
      ? priorGoal
      : freshGoal || priorGoal || "";
  const latestOutcome = summarizeOutcome(events.assistantMessages) || priorState?.summary || "";
  const meaningful =
    Boolean(goal) || allFiles.length > 0 || events.assistantMessages.length > 0;

  let sessionUpdated = false;
  if (meaningful && sessionId) {
    const parts = [];
    if (goal) parts.push(`Objetivo: ${goal}`);
    if (allFiles.length) parts.push(`Arquivos: ${allFiles.slice(0, 8).join(", ")}`);
    if (latestOutcome) parts.push(`Estado/Saída: ${latestOutcome}`);
    if (allErrors.length && !allFiles.length) {
      const cleanErr = allErrors.find((e) => !TRIVIAL_ERROR_RX.test(e));
      if (cleanErr) parts.push(`Erro aberto: ${cleanErr.slice(0, 120)}`);
    }
    const digest = parts.join(" | ");
    if (digest.length >= 20) {
      const titleGoal = (
        (!isWeakGoal(goal) ? goal : "") ||
        (latestOutcome && latestOutcome.length >= 20 ? latestOutcome : "") ||
        allFiles[0] ||
        goal ||
        "Sessão técnica"
      ).slice(0, 78);
      saveMemory(db, {
        projectKey,
        kind: "session",
        title: `[${agent}] ${titleGoal}`,
        content: digest,
        tags: [agent, ...allFiles.slice(0, 6)],
        entities: allFiles.slice(0, 8),
        agent,
        sessionId,
        branch,
        salience: 0.58,
        timestamp: ts,
      });
      sessionUpdated = true;
    }
  }

  return {
    saved: savedCount,
    todosClosed,
    sessionUpdated,
    details,
    mergedState: {
      goal,
      summary: latestOutcome,
      filesTouched: allFiles,
      commands: allCommands,
      errorsSeen: allErrors,
    },
  };
}
