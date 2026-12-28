import {
  MessageKindSchema,
  ReferenceComparisonSchema,
  ResultShareSchema,
} from "@mars/contracts";
import { z } from "zod";
import {
  ReactionEmojiSchema,
  ReferenceKindSchema,
  TeamErrorCodeSchema,
} from "../../../../packages/team-chat/src/schemas";
import type { TeamChatMethod } from "../shared/team-chat";

const str = z.string();
const number = z.number().int().nonnegative();
const bool = z.boolean();
const object = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const user = object({ user_id: str, handle: str, display_name: str });
const conversation = object({
  conversation_id: str,
  kind: z.enum(["dm", "group"]),
  title: str,
  member_ids: str.array(),
  pinned: bool,
  read_cursor: number,
  last_sequence: number,
  unread_count: number,
  first_unread_sequence: number.nullable(),
  last_message: object({
    author_id: str,
    excerpt: str,
    created_at: str,
  }).nullable(),
});
const state = object({
  connected: bool.optional(),
  label: z.enum(["SERVICE", "FIXTURE"]),
  viewer: str,
  users: user.array(),
  conversations: conversation.array(),
  capabilities: object({
    reactions: bool,
    search: bool,
    realtime: bool,
    references: bool.optional(),
    agent: bool.optional(),
    links: bool.optional(),
    shares: bool.optional(),
  }),
  mention_index: object({
    users: user.array().optional(),
    agent_available: bool.optional(),
    repos: object({
      repo_id: str,
      name: str,
      commit_sha: str,
      files: object({
        path: str,
        line_count: number,
        symbols: object({ name: str, line: number }).array(),
      }).array(),
    }).array(),
  }),
});
const reaction = object({
  emoji: ReactionEmojiSchema,
  count: number,
  mine: bool,
});
const restricted = object({
  state: z.literal("restricted"),
  reference_id: str,
});
const reference = object({
  state: z.literal("ok"),
  reference_id: str,
  kind: ReferenceKindSchema,
  repo_name: str,
  path: str,
  commit_sha: str,
  short_sha: str,
  symbol: str.nullable(),
});
const message = object({
  kind: MessageKindSchema.optional(),
  payload: ResultShareSchema.optional(),
  message_id: str,
  conversation_id: str,
  author_id: str,
  author_name: str,
  sequence: number,
  client_message_id: str,
  body: str,
  created_at: str,
  reply_to: object({
    message_id: str,
    author_name: str,
    excerpt: str,
  }).nullable(),
  reactions: reaction.array(),
  references: z
    .union([
      restricted,
      reference.extend({
        repo_id: str,
        line_start: number.nullable(),
        line_end: number.nullable(),
      }),
    ])
    .array(),
});
const results = {
  "team.state": state,
  "team.switchViewer": state,
  "team.open": object({
    conversation,
    messages: message.array(),
    older_cursor: str.nullable(),
  }),
  "team.send": object({ message_id: str, sequence: number, duplicate: bool }),
  "team.markRead": object({ read_cursor: number }),
  "team.setPinned": object({ pinned: bool }),
  "team.setReaction": object({ reactions: reaction.array() }),
  "team.resolveReference": z.union([
    restricted,
    object({ state: z.literal("unavailable"), reference_id: str }),
    reference.extend({
      lines: object({ number, text: str }).array(),
      highlight: object({ start: number, end: number }).nullable(),
      comparison: ReferenceComparisonSchema.optional(),
    }),
  ]),
  "team.search": object({ query: str, hits: message.array() }),
  "team.searchCode": object({
    repo_id: str,
    repo_name: str,
    path: str,
    commit_sha: str,
    rank: z.number(),
  }).array(),
} satisfies Record<TeamChatMethod, z.ZodTypeAny>;
const failure = object({ ok: z.literal(false), code: TeamErrorCodeSchema });
export function teamReplies(method: TeamChatMethod, reply: unknown) {
  return (
    failure.safeParse(reply).success ||
    object({ ok: z.literal(true), value: results[method] }).safeParse(reply)
      .success
  );
}
