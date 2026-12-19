// omni-mem: Secret redaction firewall & self-injection / boilerplate stripper

const SECRET_RULES = [
  // OpenAI / Anthropic / proxy / platform tokens
  { rx: /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_\-]{16,})\b/g, repl: "[REDACTED]" },
  { rx: /\b(?:tpk_[A-Za-z0-9_\-]{16,})\b/g, repl: "[REDACTED]" },
  { rx: /\b(?:gh[pousr]_[A-Za-z0-9]{20,})\b/g, repl: "[REDACTED]" },
  { rx: /\b(?:github_pat_[A-Za-z0-9_]{20,})\b/g, repl: "[REDACTED]" },
  { rx: /\b(?:AIza[0-9A-Za-z\-_]{25,})\b/g, repl: "[REDACTED]" },
  { rx: /\b(?:xox[baprs]-[0-9A-Za-z\-]{12,})\b/g, repl: "[REDACTED]" },
  { rx: /\b(?:AKIA[0-9A-Z]{16})\b/g, repl: "[REDACTED]" },
  { rx: /\b(?:eyJ[A-Za-z0-9_\-]{15,}\.eyJ[A-Za-z0-9_\-]{15,}\.[A-Za-z0-9_\-]{10,})\b/g, repl: "[REDACTED]" },
  // Bearer tokens
  { rx: /(\bBearer\s+)[A-Za-z0-9._\-~+/]{16,}=*/gi, repl: "$1[REDACTED]" },
  // Key-value assignments for secrets/passwords/tokens
  {
    rx: /(\b(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|oauth[_-]?token|secret[_-]?key|password|passwd|private[_-]?key)\s*[:=]\s*["']?)([^\s"',;}\]]{8,})(["']?)/gi,
    repl: "$1[REDACTED]$3",
  },
  // Private key blocks
  {
    rx: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    repl: "[REDACTED_PRIVATE_KEY]",
  },
];

const WRAPPER_TAG_BLOCKS = [
  /<omni-mem(?:\s+[^>]*)?>[\s\S]*?<\/omni-mem>/gi,
  /<omni-mem-recall(?:\s+[^>]*)?>[\s\S]*?<\/omni-mem-recall>/gi,
  /<claude-mem-context(?:\s+[^>]*)?>[\s\S]*?<\/claude-mem-context>/gi,
  /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi,
  /<command-name>[\s\S]*?<\/command-name>/gi,
  /<command-message>[\s\S]*?<\/command-message>/gi,
  /<command-args>[\s\S]*?<\/command-args>/gi,
];

export function redactSecrets(text) {
  if (!text || typeof text !== "string") return "";
  let out = text;
  for (const { rx, repl } of SECRET_RULES) {
    out = out.replace(rx, repl);
  }
  return out;
}

export function stripInjectedWrappers(text) {
  if (!text || typeof text !== "string") return "";
  let out = text;
  for (const rx of WRAPPER_TAG_BLOCKS) {
    out = out.replace(rx, " ");
  }
  out = out.replace(/<\/?USER_REQUEST>/gi, "");
  out = out.replace(/\[agy-fast startup snapshot\][\s\S]*$/i, "");
  out = out.replace(/^\s*\[Cook\]\s*/gim, "");
  out = out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  return out.replace(/\r\n/g, "\n").trim();
}

export function stripMarkdownFileLinks(text) {
  if (!text || typeof text !== "string") return "";
  return text
    .replace(/\[([^\]]{1,120})\]\(\s*<?file:\/\/\/[^)\s>]+>?\s*\)/gi, "$1")
    .replace(/\[([^\]]{1,120})\]\(\s*<?file:\/\/\/[^\s>]*$/gi, "$1")
    .replace(/\[([^\]]{1,120})\]\(\s*<[A-Za-z]:[\\/][^>]+>\s*\)/g, "$1")
    .replace(/\[([^\]]{1,120})\]\(\s*<[A-Za-z]:[\\/][^>]*$/g, "$1");
}

export function cleanText(text, maxLen = 600) {
  if (!text || typeof text !== "string") return "";
  let out = redactSecrets(stripMarkdownFileLinks(stripInjectedWrappers(text)));
  out = out.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (out.length > maxLen) {
    out = out.slice(0, Math.max(0, maxLen - 1)).trimEnd() + "…";
  }
  return out;
}
