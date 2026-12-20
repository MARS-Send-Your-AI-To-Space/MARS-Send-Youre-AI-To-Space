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

type Mask = (text: string, peer?: string) => string;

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
  peer?: string,
) {
  if (!text.includes("<gen-ui")) return mask(text, peer);
  const priorHidden = hidden.size;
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
    } else {
      // An implicit ID is the original Markdown offset. Pin it before an
      // earlier mask changes that offset, including for future submissions.
      replacement = raw.replace(
        /^(<gen-ui\s+name="\w+")(?=\s*>)/,
        '$1 id="' + parsed.id + '"',
      );
    }
    if (replacement === raw) continue;
    safe += text.slice(cursor, from) + replacement;
    cursor = to;
  }
  const prepared = safe + text.slice(cursor);
  const masked = mask(prepared, peer);
  return masked === prepared && priorHidden === hidden.size ? text : masked;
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

// Another device may be the only one that knows an opaque provider key.
// Accept only replacements of key-shaped spans, never edits to the rest
// of the field. Compare literal segments, not a regex built from peer text.
function maskedCopy(text: string, peer: string) {
  if (!peer.includes("[redacted]")) return false;
  const [start = "", ...parts] = peer.split("[redacted]");
  if (!text.startsWith(start)) return false;
  let cursor = start.length;
  for (const [i, part] of parts.entries()) {
    const end =
      i === parts.length - 1
        ? text.length - part.length
        : text.indexOf(part, cursor + 1);
    if (
      end <= cursor ||
      !text.startsWith(part, end) ||
      !/^[\x21-\x7e]{1,512}$/.test(text.slice(cursor, end))
    )
      return false;
    cursor = end + part.length;
  }
  return true;
}

// An opaque provider key may be rotated or removed before the next sync.
// Remember only the masked view of affected fields, never the key itself.
export function cloudMask(db: DatabaseSync, known: readonly string[]) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS chat_masks (digest TEXT PRIMARY KEY, masked TEXT NOT NULL)",
  );
  const read = db.prepare("SELECT masked FROM chat_masks WHERE digest = ?");
  const save = db.prepare(
    "INSERT OR REPLACE INTO chat_masks (digest, masked) VALUES (?, ?)",
  );
  function project(text: string, digest = sha256(text)) {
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
  }
  const mask: Mask = (text, peer) => {
    const digest = sha256(text);
    const masked = project(text, digest);
    if (peer === masked || !peer?.includes("[redacted]")) return masked;
    // Apply our masks to the peer too: each install may know a different
    // key in the same message, or only recognize part of an opaque key.
    const combined = project(peer);
    if (
      combined !== masked &&
      (maskedCopy(masked, combined) ||
        (combined === "[redacted]" && masked.includes("[redacted]")))
    ) {
      save.run(digest, cloudText(combined));
      return combined;
    }
    return masked;
  };
  // When a peer had to drop a credential-bearing ID, remember the whole
  // action instead of guessing which of its identifiers contained the key.
  function omitted(action: Interaction, peer?: string) {
    const digest = sha256(cloudActionText(action));
    if (read.get(digest)?.masked === "[redacted]") return true;
    if (peer !== "[redacted]") return false;
    save.run(digest, "[redacted]");
    return true;
  }
  return { mask, omitted };
}

function cloudInteraction(
  { action, messageIndex }: Interaction,
  mask: Mask,
  peer?: Interaction,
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
  const previous =
    peer?.messageIndex === messageIndex &&
    peer.action.componentId === action.componentId &&
    peer.action.event === "submit"
      ? peer.action.payload.values
      : undefined;
  for (const [key, value] of Object.entries(values)) {
    const other = previous?.[key];
    if (mask(key) !== key) return;
    if (credentialField(key)) values[key] = "[redacted]";
    else if (typeof value === "string")
      values[key] = cloudText(
        mask(value, typeof other === "string" ? other : undefined).slice(
          0,
          256,
        ),
      );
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
  { mask, omitted }: ReturnType<typeof cloudMask>,
  peer?: AssistantSession,
): AssistantSession {
  const hidden = new Set<string>();
  const projected = messages.map(({ role, content, interaction }, index) => {
    const other = peer?.messages[index];
    if (
      interaction &&
      (hidden.has(
        `${interaction.messageIndex}:${interaction.action.componentId}`,
      ) ||
        omitted(interaction, other?.interaction ? undefined : other?.content))
    )
      return { role, content: "[redacted]" };
    const safe =
      interaction && cloudInteraction(interaction, mask, other?.interaction);
    const text = interaction
      ? safe
        ? cloudActionText(safe)
        : "[redacted]"
      : cloudContent(content, index, hidden, mask, other?.content);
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
      : mask(excerpt, peer?.title.slice(prefix.length));
  return {
    id,
    title: cloudText((prefix + safeTitle).slice(0, 100)),
    messages: projected,
  };
}

type Projection = { chat: AssistantSession; wire: AssistantSession };

function original(message: AssistantSession["messages"][number] | undefined) {
  return message?.interaction
    ? cloudActionText(message.interaction)
    : cloudText(message?.content ?? "");
}

export function mergeCloudMessages(local: Projection, remote: Projection) {
  const left = local.wire.messages;
  const right = remote.wire.messages;
  const common = Math.min(left.length, right.length);
  // JSONB can reorder form fields. Compare by value and keep the server's
  // order in the shared prefix so the next poll does not write it again.
  for (let i = 0; i < common; i++) {
    if (!isDeepStrictEqual(left[i], right[i])) return;
    // Two different legacy turns can collapse to one masked value. If both
    // originals are available, don't append a continuation to the wrong one.
    const a = original(local.chat.messages[i]);
    const b = original(remote.chat.messages[i]);
    const shared = original(left[i]);
    if (
      a !== b &&
      a !== shared &&
      b !== shared &&
      !maskedCopy(a, b) &&
      !maskedCopy(b, a)
    )
      return;
  }
  return [...right, ...left.slice(common)];
}
