import { SECRET_TOKEN_PATTERNS } from "./secret-shapes";

const MASK = "[redacted]";
// Display boundaries also see quoted JSON, CLI arguments, URLs and provider
// formats not covered by the cross-language publishability policy.
const privateKey =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const tokens = [
  ...SECRET_TOKEN_PATTERNS.map((p) => new RegExp(p.source, p.flags + "g")),
  /(?<![a-z0-9])(?:sk-|xai-|gsk_|AIza|nvapi-|hf_|glpat-|npm_|csk-)[a-z0-9_-]{16,}/gi,
  /\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+/gi,
];
const codePrefix =
  "(?:one[ _-]?time|otp|mfa|2fa|auth|access|login|security|verification|recovery|backup)";
const passcode = `(?:pass[ _-]?code|otp|${codePrefix}[ _-]?(?:code|pin|pass[ _-]?code|password))`;
const field = String.raw`(?:api[ _-]?key|(?:access|auth|refresh|id|session|private|api|security)?[ _-]?token|(?:client[ _-]?)?secret|password|passwd|${passcode}|authorization|cookie|aws_secret_access_key)`;
const sensitiveField = new RegExp(`(?:^|[_-])${field}$`, "i");
const pendingCredential = new RegExp(
  String.raw`(?:\b|_)(?:${field}[*_]{0,2}(?:\s*[:=]|\s*$)|(?:bearer|basic|api|refresh|session|client|private|id|pass|one|${codePrefix}(?:[ _-]?pass)?)\s*$)|[?&](?:key|sig|signature)=|--\w`,
  "i",
);

const shellFence =
  /^[ \t]*(?:`{3,}|~{3,})[ \t]*(?:bash|zsh|ksh|sh|shell)[ \t]*\r?$/im;

/** Keep labels and shell delimiters until a later delta supplies the value. */
export function hasCredentialContext(prefix: string) {
  return (
    pendingCredential.test(prefix) ||
    inShellFence(prefix, prefix.length) ||
    /(?:^|\n)[ \t]*\$[ \t]+[^\n]*$/.test(prefix) ||
    /(?:^|\n|[;&|(])[ \t]*(?:\/(?:usr\/)?bin\/)?(?:sudo|env|bash|sh|zsh|ksh)[ \t]+[^\n]*$/.test(
      prefix,
    ) ||
    /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]+$/.test(prefix)
  );
}
const assignedField = String.raw`${field}["']?[*_]{0,2}\s*[:=][*_]{0,2}`;
// A quoted label closes before the separator. Otherwise the entire
// quoted string is the previous field's value, even if it starts "token=".
const followingCredential = new RegExp(
  String.raw`^(?:--${field}\s|[+*_\x60-]{0,4}(["']?)(?:[\w.-]+[_.-])?${field}\1[*_]{0,2}\s*[:=])`,
  "i",
);
const assignment = new RegExp(
  String.raw`((?:(?:\b|_)(?!cookie:|authorization:[ \t]*["'\x60])${assignedField}|[?&](?:key|sig|signature)=|--${field}\s)\s*)(\\"(?:[^"\\]|\\[^"])*(?:\\"|$)|"(?:[^"\\]|\\.)*(?:"|$)|'[^']*(?:'|$)|(?:(?:Bearer|Basic|Token)\s+)?(?:\[redacted\]|[^\s"'&,;<>}]+))`,
  "gi",
);
const negatedStatus =
  /^not[ \t]+(?:required|needed|configured|set|provided)\.?[ \t]*(?:\r?\n|$)/i;
// A declaration reading a credential is not a literal credential. Only
// exempt references and argument-free calls, never embedded string values.
const credentialReference =
  /^(?:(?:await\s+)?[\w$]+(?:\.[\w$]+)*\(\s*\)|process\.env\.[\w$]+)(?=\s*;|\s*$)/;

// Additions don't belong to the old file, and deletions don't belong to
// the new one. Context lines can continue a header on either side.
function maskDiffFolds(text: string) {
  if (!/^[+-]/m.test(text)) return text;
  let oldIndent: number | undefined;
  let newIndent: number | undefined;
  return text
    .split("\n")
    .map((line) => {
      const marker = line[0];
      if (marker !== "+" && marker !== "-" && marker !== " ") {
        oldIndent = newIndent = undefined;
        return line;
      }
      const content = line.slice(1);
      // Whitespace-only folds add no value but the header is still open.
      if (/^[ \t]+\r?$/.test(content)) return line;
      const header =
        /^[ \t]*(?:(?:set-)?cookie|(?:proxy-)?authorization):/i.test(content);
      // A sibling YAML key or Markdown bullet is not a continuation.
      const indent = content.search(/[^ \t]/);
      const oldFold =
        marker !== "+" && oldIndent !== undefined && indent > oldIndent;
      const newFold =
        marker !== "-" && newIndent !== undefined && indent > newIndent;
      if (marker !== "+" && !oldFold) oldIndent = header ? indent : undefined;
      if (marker !== "-" && !newFold) newIndent = header ? indent : undefined;
      const folded = oldFold || newFold;
      // YAML cookie policy is public. Keep tracking the header in case
      // other indented lines contain a value rather than a policy flag.
      if (
        folded &&
        /^[ \t]*(?:same[_-]?site:[ \t]+(?:strict|lax|none)|(?:secure|http[_-]?only):[ \t]+(?:true|false))[ \t]*\r?$/i.test(
          content,
        )
      )
        return line;
      return folded ? marker + content.replace(/\S[^\r\n]*/, MASK) : line;
    })
    .join("\n");
}

function maskHeaders(text: string): string {
  if (!/\b(?:cookie|authorization):/i.test(text)) return text;
  // Delimit quoted examples at word boundaries, not at apostrophes inside
  // prose. A raw header covers its full line and any folded continuations.
  function header(line: string) {
    let out = "";
    let cursor = 0;
    // A JSON string can itself contain quoted shell arguments.
    const names =
      /(\\?["'\x60])?\b(?:(?:set-)?cookie|(?:proxy-)?authorization):[ \t]*/gi;
    for (const match of line.matchAll(names)) {
      if (match.index < cursor) continue;
      const start = match.index + match[0].length;
      const quote = match[1];
      const close = quote ? line.indexOf(quote, start) : -1;
      const end = close < 0 ? line.length : close;
      const value = line.slice(start, end);
      out += line.slice(cursor, start) + (value.trim() ? MASK : value);
      cursor = end;
      if (cursor === line.length) break;
    }
    return out + line.slice(cursor);
  }
  return maskDiffFolds(text).replace(
    /^[+-][ \t]*(?:(?:set-)?cookie|(?:proxy-)?authorization):[^\r\n]*|(?:(?<![\p{L}\p{N}_])|(?=["'\x60](?:(?:set-)?cookie|(?:proxy-)?authorization):))(["'\x60])(?:\\.|(?!\1)[^\\\r\n])*\1(?![\p{L}\p{N}_])|\b(?:cookie|authorization):[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/gimu,
    (match, quote: string | undefined) => {
      if (!quote) return header(match);
      if (quote === '"' && /\\[rn]/.test(match)) {
        // Diff cards encode the same line boundaries inside a JSON string.
        try {
          const decoded: string = JSON.parse(match);
          if (/[\r\n]/.test(decoded)) {
            const safe = maskHeaders(decoded);
            return safe === decoded ? match : JSON.stringify(safe);
          }
        } catch {
          // Treat non-JSON quoted strings as plain text below.
        }
      }
      return quote + header(match.slice(1, -1)) + quote;
    },
  );
}

function startsSetting(prefix: string, rest: string) {
  // Re-scan the next credential from its label, regardless of how the
  // previous empty field was written (e.g. TOKEN= followed by Password:).
  if (followingCredential.test(rest)) return true;
  // Match the label's syntax and indentation first. An arbitrary lower-case
  // word followed by '=' can be part of a wrapped password, even after a gap.
  const env = /=\s*\n$/.test(prefix);
  if (!env && !/:\s*\n[ \t]*$/.test(prefix)) return false;
  if (env && /^export[ \t]+[a-z_]\w*[ \t]*=/i.test(rest)) return true;
  const setting = env
    ? /^([a-z_]\w*)[ \t]*=[ \t]*([^=\s][^\r\n]*)/i.exec(rest)
    : /^([a-z_][\w.-]*):[ \t]+([^\r\n]+)/i.exec(rest);
  if (!setting) return false;
  const [, key, value] = setting;
  if (!key || !value) return false;
  if (env && /^[A-Z_][A-Z0-9_]*$/.test(key)) return true;
  const scalar = value.trimEnd();
  return (
    (/^endpoint$/i.test(key) &&
      /^(?:https?:\/\/)?[\w.-]+(?::\d+)?(?:\/\S*)?$/i.test(scalar)) ||
    ((/(?:^|[_-])(?:port|count|timeout|limit|retries)$/i.test(key) ||
      (!env && /^[a-z]+(?:[_.-][a-z]+)+$/i.test(key))) &&
      /^\d+$/.test(scalar)) ||
    ((!env || /(?:^|[_-])(?:enabled|disabled|debug)$/i.test(key)) &&
      /^(?:true|false)$/i.test(scalar)) ||
    (/^(?:(?:host|user)(?:name)?|mode)$/i.test(key) && /^[\w.-]+$/.test(scalar))
  );
}

function inShellFence(text: string, offset: number) {
  const start = Math.max(
    text.lastIndexOf("```", offset),
    text.lastIndexOf("~~~", offset),
  );
  if (start < 0) return false;
  const end = text.indexOf("\n", start);
  const line = text.slice(
    text.lastIndexOf("\n", start) + 1,
    end < 0 ? undefined : end,
  );
  return shellFence.test(line);
}

export function startsShellScript(prefix: string) {
  // Shell names printed as arguments do not introduce a nested script.
  const options =
    /(?:^[ \t]*(?:\$[ \t]+)?|[;&|(][ \t]*)(?:(?:sudo|env)[ \t]+)*(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh|ksh)((?:[ \t]+--?[\w-]+)+)[ \t]+$/.exec(
      prefix,
    )?.[1];
  return !!options && /(?:^|\s)-[a-zA-Z]*c[a-zA-Z]*(?:\s|$)/.test(options);
}

// Decode one layer of outer quoting before reading the inner script.
function scriptIndex(text: string, index: number, script: string) {
  return script === '"' &&
    text.charAt(index) === "\\" &&
    /["\\]/.test(text.charAt(index + 1))
    ? index + 1
    : index;
}

// Inside a quoted script a comment ends at the outer quote or newline,
// whichever comes first. Inner quote marks in the comment are prose.
function commentEnd(text: string, start: number, script: string) {
  for (let i = start; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === script || ch === "\r" || ch === "\n") return i;
    if (script === '"' && ch === "\\") i++;
  }
  return text.length;
}

// Only a clear assignment ends at unquoted whitespace. For printed text
// or ambiguous arguments, mask through the rest of the command instead.
function shellWordEnd(
  text: string,
  lineStart: number,
  start: number,
  literalLines: ReadonlyMap<number, number>,
) {
  let quote = "";
  let script = "";
  let commandStart = lineStart;
  let wordStart = true;
  let assignment = false;
  let i = lineStart;
  let enclosing = false;
  let closing = "";
  let depth = 0;
  for (; i < text.length; i++) {
    if (i === start) {
      enclosing = !!quote;
      assignment =
        !enclosing &&
        /^[ \t]*(?:\$[ \t]+)?(?:(?:export|env|local|readonly)[ \t]+)?(?:[a-zA-Z_]\w*=[\w./:@+-]*[ \t]+)*[a-zA-Z_]\w*=$/.test(
          text.slice(commandStart, start),
        );
    }
    // Here-document data cannot balance a substitution's parentheses.
    if (depth) i = literalLines.get(i) ?? i;
    let ch = text.charAt(i);
    if (ch === script) {
      if (i >= start) break;
      script = "";
      wordStart = false;
      continue;
    }
    i = scriptIndex(text, i, script);
    ch = text.charAt(i);
    if (ch === "#" && !quote && wordStart) {
      const end = commentEnd(text, i, script);
      // A comment ends its line, not an unfinished substitution.
      if (end >= start && !depth) return { end, closing };
      i = end - 1;
      continue;
    }
    wordStart = !quote && /[\s;&|()]/.test(ch);
    if (ch === "\\" && quote !== "'") {
      i = scriptIndex(text, i + 1, script);
    } else if (quote) {
      if (ch === quote) {
        // The label's enclosing quote must survive, but the shell word
        // can continue in adjacent segments after that quote.
        if (enclosing) {
          closing = script === '"' && ch === '"' ? '\\"' : ch;
          enclosing = false;
        }
        quote = "";
      }
    } else if (ch === "'" || ch === '"' || ch === "`") {
      if (i < start && !script && startsShellScript(text.slice(lineStart, i))) {
        script = ch;
        commandStart = i + 1;
        wordStart = true;
      } else quote = ch;
    } else if (i < start && /[;&|(]/.test(ch)) {
      commandStart = i + 1;
    } else if (i >= start) {
      if (ch === "(") depth++;
      else if (ch === ")" && depth) depth--;
      else if (
        !depth &&
        (/[\r\n;&|<>()]/.test(ch) || (assignment && /\s/.test(ch)))
      )
        break;
    }
  }
  while (!assignment && i > start && /[ \t]/.test(text.charAt(i - 1))) i--;
  return { end: Math.min(i, text.length), closing };
}

function maskAssignments(text: string) {
  // A broken quote in a Markdown example ends at its closing fence.
  // Keep the opener with its body so shell assignments retain their context.
  let open = "";
  let start = 0;
  let result = "";
  for (const line of text.matchAll(/^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)/gm)) {
    const marker = line[1];
    if (!marker) continue;
    if (!open) {
      open = marker;
    } else if (marker.startsWith(open) && !line[2]?.trim()) {
      const end = line.index - (text[line.index - 2] === "\r" ? 2 : 1);
      result +=
        maskBlock(text.slice(start, end)) +
        text.slice(end, line.index) +
        line[0];
      start = line.index + line[0].length;
      open = "";
    }
  }
  return result + maskBlock(text.slice(start));
}

// Process encoded multiline JSON values as a unit. Otherwise a literal
// backslash-n can look like the value of an empty credential field.
const encodedLines = /"(?:[^"\\\r\n]|\\[^rn])*\\[rn](?:[^"\\\r\n]|\\.)*"/;

// A here-document is data, even inside a shell fence. In particular,
// whitespace in a dotenv password is not the start of a new command.
function hereDocLines(text: string) {
  const literal = new Map<number, number>();
  if (!text.includes("<<")) return literal;
  const delimiters: { marker: string; stripTabs: boolean }[] = [];
  const redirect =
    /(?<!<)<<-?[ \t]*(?:"([^"]+)"|'([^']+)'|\\?([^\s<>&;|()]+))/y;
  const arithmetic = /\(\(.*?\)\)/y;
  let quote = "";
  let script = "";
  for (const line of text.matchAll(/^[^\r\n]*/gm)) {
    let source = line[0];
    const pending = delimiters[0];
    if (pending) {
      const body = pending.stripTabs ? source.replace(/^\t+/, "") : source;
      if (body === pending.marker) {
        delimiters.shift();
        continue;
      }
      // The outer quote terminates the script, not the inner marker.
      if (!script || !body.startsWith(pending.marker + script)) {
        literal.set(line.index, line.index + source.length);
        continue;
      }
      delimiters.shift();
      source = body.slice(pending.marker.length + 1);
      script = "";
    }
    // Quotes can span command lines; apostrophes in comments cannot close them.
    if (shellFence.test(source)) quote = script = "";
    let wordStart = true;
    for (let i = 0; i < source.length; i++) {
      const outer = source.charAt(i) === script;
      i = scriptIndex(source, i, script);
      const ch = source.charAt(i);
      // An escaped separator belongs to the current word, so a following
      // hash cannot start a comment and hide a real redirection.
      if (ch === "#" && !quote && wordStart) {
        i = commentEnd(source, i, script) - 1;
        continue;
      }
      wordStart = !quote && /[\s;&|()]/.test(ch);
      if (ch === "\\" && quote !== "'") {
        i = scriptIndex(source, i + 1, script);
        continue;
      }
      if (quote) {
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === "'" || ch === '"') {
        if (outer) script = "";
        else if (!script && startsShellScript(source.slice(0, i))) script = ch;
        else quote = ch;
        continue;
      }
      if (ch === "(") {
        arithmetic.lastIndex = i;
        if (arithmetic.test(source)) i = arithmetic.lastIndex - 1;
        continue;
      }
      if (ch !== "<") continue;
      redirect.lastIndex = i;
      const match = redirect.exec(source);
      if (!match) continue;
      i = redirect.lastIndex - 1;
      const marker = match[1] ?? match[2] ?? match[3];
      if (marker)
        delimiters.push({ marker, stripTabs: match[0].startsWith("<<-") });
    }
  }
  return literal;
}

function maskBlock(text: string) {
  const literalLines = hereDocLines(text);
  let out = "";
  let cursor = 0;
  let tailBoundary: RegExp | undefined;
  // Only extend an unquoted password through the gap before the next
  // assignment. Its label and value must be processed together.
  function gap(end: number) {
    const between = text.slice(cursor, end);
    if (!tailBoundary || /^[\s*_]*$/.test(between)) return between;
    const boundary = between.search(tailBoundary);
    const tail = boundary < 0 ? between : between.slice(0, boundary);
    // Preserve trailing syntax, never a brace inside a passphrase.
    const closing =
      /(?:[}\]]+,?|(?:<\/[\w:.-]+>)+)[ \t]*$/.exec(tail)?.[0] ?? "";
    if (boundary >= 0) return closing + between.slice(boundary);
    return closing || (end < text.length ? " " : "");
  }
  const fields = text.includes("\\")
    ? new RegExp(encodedLines.source + "|" + assignment.source, "gi")
    : new RegExp(assignment);
  for (let match = fields.exec(text); match; match = fields.exec(text)) {
    const [raw, prefix, value] = match;
    if (!prefix) {
      // A quoted shell argument or password fragment is not a JSON value.
      let before = match.index - 1;
      while (before >= 0 && /\s/.test(text.charAt(before))) before--;
      if (
        (before >= 0 && !":[,".includes(text.charAt(before))) ||
        // A closing JSON string and the next property also delimit a
        // password, even in a compact object on one diff line.
        (tailBoundary &&
          !/[\r\n]|"\s*,\s*"(?:[^"\\]|\\.)*"\s*:\s*$/.test(
            text.slice(cursor, match.index),
          ))
      ) {
        fields.lastIndex = match.index + 1;
        continue;
      }
      try {
        const decoded: string = JSON.parse(raw);
        const safe = maskAssignments(decoded);
        out +=
          gap(match.index) + (safe === decoded ? raw : JSON.stringify(safe));
        cursor = match.index + raw.length;
        tailBoundary = undefined;
      } catch {
        fields.lastIndex = match.index + 1;
      }
      continue;
    }
    if (!prefix || !value) continue;
    out += gap(match.index);
    cursor = match.index + raw.length;
    tailBoundary = undefined;
    const next = match.index + prefix.length;
    // At the end of a JSON string the quote closes the enclosing diff or
    // message; it does not start a quoted credential on the next field.
    if (
      (prefix.includes("\n") &&
        startsSetting(prefix, text.slice(next).replace(/^[+-][ \t]+/, ""))) ||
      (/^"\s*[,}\]]/.test(text.slice(next)) &&
        /[:,\[]\s*"(?:[^"\\\r\n]|\\.)*$/.test(text.slice(0, next)))
    ) {
      out += prefix;
      fields.lastIndex = next;
      cursor = next;
      continue;
    }
    if (
      (prefix.includes(":") && negatedStatus.test(text.slice(next))) ||
      (prefix.includes("=") &&
        /\b(?:const|let|var)\b\s*$/.test(text.slice(0, match.index)) &&
        credentialReference.test(text.slice(next)))
    ) {
      out += raw;
      continue;
    }
    // Keep JSON scalar types consistent with redactData. Quoted strings
    // like "null" are still credentials, unlike an actual null.
    if (/"\s*:\s*$/.test(prefix) && /^\s*[,}]/.test(text.slice(cursor))) {
      if (/^(?:null|true|false)$/.test(value)) {
        out += raw;
        continue;
      }
      if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) {
        out += prefix + "0";
        continue;
      }
    }
    const quote = /^(?:\\"|["'])/.exec(value)?.[0] ?? "";
    const line = text.slice(
      text.lastIndexOf("\n", match.index - 1) + 1,
      match.index,
    );
    if (
      value !== MASK &&
      /^[\w -]+=$/i.test(prefix) &&
      !literalLines.has(match.index - line.length) &&
      /(?:^|[\s'";&|()])\w*$/.test(line) &&
      !/\?[^\s'"]*&[\w-]*$/.test(line) &&
      (/^\s*\$[ \t]+/.test(line) ||
        inShellFence(text, match.index) ||
        (/["']/.test(line) &&
          startsShellScript(line.slice(0, line.search(/["']/)))))
    ) {
      const { end, closing } = shellWordEnd(
        text,
        match.index - line.length,
        next,
        literalLines,
      );
      const wrapper =
        !closing && end === cursor && quote !== '\\"' ? quote : "";
      out += prefix + wrapper + MASK + wrapper + closing;
      fields.lastIndex = cursor = end;
      continue;
    }
    out += prefix + quote + MASK + quote;
    if (
      !quote &&
      value !== MASK &&
      /(?:password|passwd)[*_]{0,2}\s*[:=]/i.test(prefix)
    ) {
      // Punctuation alone cannot end a plain-text passphrase. A closing
      // delimiter is meaningful only within a mapping or quoted example.
      const mapping = line.lastIndexOf("{") > line.lastIndexOf("}");
      const quoted = (line.match(/["\x60]/g)?.length ?? 0) % 2 === 1;
      if (/[?&]/.test(text.charAt(match.index - 1)))
        tailBoundary = /[\s&#"'\\\x60]/;
      else if (mapping)
        tailBoundary =
          /[\r\n"\\\x60]|\}(?=[ \t]*,[ \t]*\{)|[,;]?[ \t,;][\w.-]+[ \t]*[:=]/;
      else if (quoted) tailBoundary = /[\r\n"\\\x60]|[ \t][\w.-]+[ \t]*[:=]/;
      else if (/(?:^|[\s(])'[^']*$/.test(line))
        tailBoundary = /[\r\n']|[ \t][\w.-]+[ \t]*[:=]/;
      else tailBoundary = /[\r\n]|[ \t][\w.-]+[ \t]*[:=]/;
    }
  }
  return out + gap(text.length);
}

export function isCredentialField(name: string) {
  return sensitiveField.test(name);
}

function maskLiteral(text: string, value: string) {
  if (!value) return text;
  const clean = text.replaceAll(value, MASK);
  if (!clean.includes("%") || /[\uD800-\uDFFF]/u.test(value)) return clean;
  const encoded = encodeURIComponent(value);
  return encoded === value ? clean : clean.replaceAll(encoded, MASK);
}

export function redactSecrets(
  text: string,
  known: readonly string[] = [],
): string {
  if (!text) return text;
  let out = maskHeaders(text.replace(privateKey, MASK));
  for (const value of known.length > 1
    ? known.toSorted((a, b) => b.length - a.length)
    : known) {
    out = maskLiteral(out, value);
  }
  out = out.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
  out = maskAssignments(out).replace(
    /\b(?:Bearer\s+(?!(?:authentication|auth|tokens?)(?![a-z0-9._~+/=-]))[a-z0-9._~+/=-]+|Basic\s+(?!authentication(?![a-z0-9._~+/=-]))[a-z0-9._~+/=-]{8,})/gi,
    MASK,
  );
  for (const pattern of tokens) out = out.replace(pattern, MASK);
  return out;
}

/** Collect only credential variables; never forward this list to clients. */
export function secretValues(
  env: Record<string, string | undefined>,
): string[] {
  return [
    ...new Set(
      Object.entries(env).flatMap(([name, value]) =>
        value && isCredentialField(name) ? [value] : [],
      ),
    ),
  ];
}

/** Copy JSON-shaped diagnostic data without editing the live request or serialized syntax. */
export function redactData<T>(value: T, known: readonly string[] = []): T {
  function copy(item: unknown, sensitive = false): unknown {
    if (sensitive && typeof item === "number") return 0;
    if (typeof item === "string")
      return sensitive ? MASK : redactSecrets(item, known);
    if (Array.isArray(item)) return item.map((child) => copy(child, sensitive));
    if (
      item &&
      typeof item === "object" &&
      (Object.getPrototypeOf(item) === Object.prototype ||
        Object.getPrototypeOf(item) === null)
    ) {
      return Object.fromEntries(
        Object.entries(item).map(([key, child]) => [
          redactSecrets(key, known),
          copy(child, sensitive || isCredentialField(key)),
        ]),
      );
    }
    return item;
  }
  return copy(value) as T;
}
