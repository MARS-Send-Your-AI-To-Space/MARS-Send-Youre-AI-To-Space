import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { isCredentialField } from "@mars/contracts";
import { sha256 } from "@mars/contracts/canonical";
import { chatParser, messageParts, readCard } from "../gen-ui/parser";
import { redactChatText } from "../gen-ui/redaction";
import { actionText, type Interaction } from "../gen-ui/useGenUIActions";
import type { AssistantSession } from "../shared/assistant";

export function cloudText(text: string) {
  return text.replaceAll("\0", "�").replace(/[\uD800-\uDFFF]/gu, "�");
}

type Mask = (text: string) => string;

function credentialField(name: string) {
  const key = name
    .replace(/\s*\((?:optional|required)\)$/i, "")
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .replace(/\s+/g, "_");
  return (
    isCredentialField(key) ||
    /(?:^|[_-])(?:passphrase|pwd|private_key)$/i.test(key)
  );
}

// A form's label can identify a password even when the submitted field
// is just "input1". Keep its defaults, options and answers off other devices.
function cloudContent(
  text: string,
  index: number,
  hidden: Set<string>,
  mask: Mask,
) {
  const masked = mask(text);
  if (!text.includes("<gen-ui")) return masked;
  const ids = new Set<string>();
  let safe = "";
  let cursor = 0;
  for (const { card, from, to } of messageParts(
    chatParser.parse(text).topNode,
  )) {
    if (!card) continue;
    const raw = text.slice(from, to);
    const parsed = readCard(raw, from, false, ids);
    if (parsed.kind !== "ready") continue;
    let replacement = raw;
    if (
      parsed.component.name === "ParameterForm" &&
      parsed.component.props.fields.some(
        ({ id, label }) => credentialField(id) || credentialField(label),
      )
    ) {
      hidden.add(`${index}:${parsed.id}`);
      replacement = "[redacted]";
    } else if (masked !== text || cursor > 0) {
      // An implicit ID is the original Markdown offset. Pin it before an
      // earlier mask changes that offset, including for future submissions.
      replacement = raw.replace(
        /^(<gen-ui\s+name="[\w]+")(?=\s*>)/,
        '$1 id="' + parsed.id + '"',
      );
    }
    if (replacement === raw) continue;
    safe += text.slice(cursor, from) + replacement;
    cursor = to;
  }
  return cursor ? mask(safe + text.slice(cursor)) : masked;
}

function redactField(text: string, known: readonly string[] = []) {
  // A scalar replacement is unsafe for JSON containers, YAML blocks,
  // nonstandard names and unquoted passwords with embedded delimiters.
  for (const match of text.matchAll(/\b([\w-]{1,128})["']?\s*[:=]\s*/g)) {
    const key = match[1];
    if (!key || !credentialField(key)) continue;
    const value = text.slice(match.index + match[0].length);
    if (
      !isCredentialField(key) ||
      /^(?:[<{|>]|\[(?!redacted\]))/.test(value) ||
      (/(?:password|passwd)$/i.test(key) && /^[^\s"',;&]+[,;&]\S/.test(value))
    )
      return "[redacted]";
  }
  const masked = redactChatText(text, known)
    .replace(/(\b(?:proxy-)?authorization:[ \t]*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/(\b[a-z][\w+.-]{0,31}:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
  // Some pasted logs are escaped JSON fragments, not complete literals.
  // Never send the unescaped version as live markup.
  if (masked.includes('\\"')) {
    const decoded = masked.replaceAll('\\"', '"');
    if (redactChatText(decoded, known) !== decoded) return "[redacted]";
  }
  return masked;
}

// An opaque provider key may be rotated or removed before the next sync.
// Remember only the masked view of affected fields, never the key itself.
export function cloudMask(db: DatabaseSync, known: readonly string[]): Mask {
  db.exec(
    "CREATE TABLE IF NOT EXISTS chat_masks (digest TEXT PRIMARY KEY, masked TEXT NOT NULL)",
  );
  const read = db.prepare("SELECT masked FROM chat_masks WHERE digest = ?");
  const save = db.prepare(
    "INSERT OR REPLACE INTO chat_masks (digest, masked) VALUES (?, ?)",
  );
  return (text) => {
    const digest = sha256(text);
    const stored = read.get(digest);
    const source = stored ? String(stored.masked) : text;
    const masked = redactField(source, known);
    if (!known.length || masked === source) return masked;
    const generic = redactField(source);
    // A custom key can overlap a token pattern, label or even the marker.
    // Don't send a partial secret or grow a new mask on each round trip.
    const safe =
      (generic !== source &&
        generic !== masked &&
        redactField(generic, known) !== masked) ||
      redactField(masked, known) !== masked
        ? "[redacted]"
        : masked;
    if (safe !== source && safe !== generic) save.run(digest, cloudText(safe));
    return safe;
  };
}

function cloudInteraction(
  { action, messageIndex }: Interaction,
  mask: Mask,
): Interaction | undefined {
  // IDs have a restricted alphabet. Omit unusable controls rather than
  // sending a credential as an ID or an invalid redaction marker.
  if (mask(action.componentId) !== action.componentId) return;
  if (
    action.event === "choose" &&
    mask(action.payload.id) !== action.payload.id
  )
    return;
  if (action.event !== "submit") return { messageIndex, action };
  const values = { ...action.payload.values };
  for (const [key, value] of Object.entries(values)) {
    if (mask(key) !== key) return;
    if (credentialField(key)) values[key] = "[redacted]";
    else if (typeof value === "string")
      values[key] = cloudText(mask(value).slice(0, 256));
  }
  return { messageIndex, action: { ...action, payload: { values } } };
}

// Action text is generated, not a second user input. JSONB may reorder
// the structured fields independently of the embedded JSON string.
function cloudActionText(interaction: Interaction) {
  const { action } = interaction;
  if (action.event !== "submit") return actionText(interaction);
  const values = Object.fromEntries(
    Object.entries(action.payload.values).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  return actionText({
    ...interaction,
    action: { ...action, payload: { values } },
  });
}

// Project a copy only. The raw prefix is still needed for saveTurn's stale-write check.
export function cloudChat(
  { id, title, messages }: AssistantSession,
  mask: Mask = redactField,
): AssistantSession {
  const hidden = new Set<string>();
  const projected = messages.map(({ role, content, interaction }, index) => {
    if (
      interaction &&
      hidden.has(
        `${interaction.messageIndex}:${interaction.action.componentId}`,
      )
    )
      return { role, content: "[redacted]" };
    const safe = interaction && cloudInteraction(interaction, mask);
    const text = interaction
      ? safe
        ? cloudActionText(safe)
        : "[redacted]"
      : cloudContent(content, index, hidden, mask);
    return {
      role,
      content: cloudText(text.slice(0, 32000)),
      ...(safe ? { interaction: safe } : {}),
    };
  });
  // A title is usually clipped from the first prompt. Redact before clipping
  // so a short, otherwise unrecognizable fragment of a key cannot escape.
  const prefix = title.match(/^(?:Offline copy · )*/)?.[0] ?? "";
  const excerpt = title.slice(prefix.length);
  const first = messages[0]?.content;
  const safeTitle =
    first && first.length > excerpt.length && first.startsWith(excerpt)
      ? projected[0]?.content.slice(0, excerpt.length)
      : mask(excerpt);
  return {
    id,
    title: cloudText((prefix + safeTitle).slice(0, 100)),
    messages: projected,
  };
}

export function mergeCloudMessages(
  local: AssistantSession["messages"],
  remote: AssistantSession["messages"],
) {
  const common = Math.min(local.length, remote.length);
  // JSONB can reorder form fields. Compare by value and keep the server's
  // order in the shared prefix so the next poll does not write it again.
  if (isDeepStrictEqual(local.slice(0, common), remote.slice(0, common)))
    return [...remote, ...local.slice(common)];
}
