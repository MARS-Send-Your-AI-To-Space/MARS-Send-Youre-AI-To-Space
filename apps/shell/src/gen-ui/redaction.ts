import {
  hasCredentialContext,
  isCredentialField,
  redactSecrets,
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

// Only a complete JSON object can end a card early. Tag text inside a string
// or an unrelated header must not discard its credential context.
function completeCard(text: string) {
  if (!text.endsWith("</gen-ui>")) return false;
  const body = text
    .slice(0, -"</gen-ui>".length)
    .replace(/^<gen-ui name="[a-z]+" id="[\w-]+">/i, "")
    .trim();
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
        if (
          !end ||
          /["\\]|<gen-ui\s/i.test(beforeHeader) ||
          hasCredentialContext(beforeHeader.replaceAll("'", ""))
        )
          return;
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
