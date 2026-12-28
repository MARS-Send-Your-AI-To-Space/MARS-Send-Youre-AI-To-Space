import {
  hasCredentialContext,
  isCredentialField,
  redactSecrets,
  startsShellScript,
} from "@mars/contracts";

// Cards are JSON embedded in Markdown. Check decoded string values too, but
// never turn an escaped tag or quote into live markup.
export function redactChatText(text: string, known: readonly string[] = []) {
  if (!text.includes("\\")) return redactSecrets(text, known);
  // Decode first: a raw assignment could otherwise eat the escape that
  // separates a diff line from the next one, or unbalance a JSON quote.
  const checked = text.replace(
    /"(?:[^"\\]|\\.)*"/g,
    (literal, offset: number) => {
      if (!literal.includes("\\")) return literal;
      // The shared redactor needs the command prefix and original escapes
      // to distinguish inner shell quotes from word boundaries.
      if (
        startsShellScript(
          text.slice(text.lastIndexOf("\n", offset) + 1, offset),
        )
      )
        return literal;
      try {
        const decoded: string = JSON.parse(literal);
        if (
          isCredentialField(decoded) &&
          /^\s*:/.test(text.slice(offset + literal.length))
        )
          return JSON.stringify(decoded);
        const safe = redactSecrets(decoded, known);
        return safe === decoded ? literal : JSON.stringify(safe);
      } catch {
        return literal;
      }
    },
  );
  return redactSecrets(checked, known);
}

function canStream(text: string) {
  return (
    !/[\\]|<gen-ui\s/i.test(text) &&
    text.split('"').length % 2 === 1 &&
    !hasCredentialContext(text.replaceAll("'", "")) &&
    !hasCredentialContext(text.replace(/['"]/g, ""))
  );
}

// Check the introduction separately from the JSON: a closing tag inside
// a string or a credential header is not a safe place to flush.
function completeCard(text: string) {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith("</gen-ui>")) return false;
  const header = /<gen-ui\s+name="[a-z]\w*"(?:\s+id="[\w-]+")?\s*>/i.exec(
    trimmed,
  );
  if (header && !canStream(trimmed.slice(0, header.index))) return false;
  const start = header ? header.index + header[0].length : 0;
  const body = trimmed.slice(start, -"</gen-ui>".length).trim();
  if (!body.startsWith("{") || !body.endsWith("}")) return false;
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

/** Hold incomplete words, headers and JSON until their credential boundaries
 * are known. Never send a raw delta that the renderer would have to retract. */
export function chatDeltaFilter(
  known: readonly string[],
  emit: (text: string) => void,
) {
  let pending = "";
  let remaining = 32000;
  return (chunk: string, final = false) => {
    pending += chunk;
    let end = pending.length;
    if (!final) {
      if (!/\s/.test(chunk) && !pending.endsWith("</gen-ui>")) return;
      if (pending.includes("-----BEGIN")) return;
      if (!completeCard(pending)) {
        end = Math.max(pending.lastIndexOf(" "), pending.lastIndexOf("\n")) + 1;
        const beforeHeader = pending
          .slice(0, end)
          .replace(/(?:^|\n)<gen-ui name="[a-z]+" id="[\w-]+">\s*$/i, "");
        if (!end || !canStream(beforeHeader)) return;
      }
      // A known value can span several words or even a card boundary.
      for (const value of known) {
        if (!value.includes(pending.charAt(end - 1))) continue;
        for (let size = Math.min(value.length - 1, end); size > 0; size--)
          if (pending.endsWith(value.slice(0, size), end)) return;
      }
    }
    const safe = redactChatText(pending.slice(0, end), known).slice(
      0,
      remaining,
    );
    pending = pending.slice(end);
    remaining -= safe.length;
    if (safe) emit(safe);
  };
}
