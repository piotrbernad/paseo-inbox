import { z } from "zod";

const Iso = z.iso.datetime();

export const MESSAGE_ID = /^\d{8}-\d{4}-[a-z0-9]+-[a-z0-9]{4}$/;

export const PersonSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
  name: z.string().min(1),
  host: z.string().min(1),
});
export type Person = z.infer<typeof PersonSchema>;

export const PersonPartySchema = z.object({ kind: z.literal("person"), person: z.string().min(1) });
export type PersonParty = z.infer<typeof PersonPartySchema>;

export const AgentPartySchema = z
  .object({
    kind: z.literal("agent"),
    role: z.string().min(1).nullable(),
    agentId: z.string().min(1).nullable(),
    title: z.string().nullable(),
    host: z.string().min(1),
    // The role of the agent that started this session (its Paseo parent), recorded at send time.
    // Its messages show under that role. Null for a session nobody started, or one recorded before
    // this existed.
    parentRole: z.string().min(1).nullable().default(null),
    // The Paseo server id of the agent's daemon, recorded at send time, so a viewer paired with that
    // daemon can open the session. Null when the daemon did not say, or recorded before this existed.
    serverId: z.string().min(1).nullable().default(null),
  })
  .refine((p) => p.role !== null || p.agentId !== null, "An agent party needs a role or an agent id.");
export type AgentParty = z.infer<typeof AgentPartySchema>;

export const PartySchema = z.union([PersonPartySchema, AgentPartySchema]);
export type Party = z.infer<typeof PartySchema>;

export const DeliverySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pending") }),
  z.object({ kind: z.literal("delivered"), at: Iso }),
  z.object({ kind: z.literal("failed"), at: Iso, error: z.string() }),
]);
export type Delivery = z.infer<typeof DeliverySchema>;

// The recipient agent's read receipt, written when it read the message (`paseo-inbox read` or
// `show`), or when the whole message went into its chat.
export const ReadSchema = z.object({
  at: Iso,
  agentId: z.string().min(1),
  // The reader's session title when it read the message.
  title: z.string().nullable().default(null),
});
export type Read = z.infer<typeof ReadSchema>;


export const AnsweredSchema = z.object({
  kind: z.literal("answered"),
  choice: z.string().nullable(),
  text: z.string(),
  by: z.string().min(1),
  at: Iso,
  delivery: DeliverySchema,
  // The asking agent's receipt for the answer.
  read: ReadSchema.nullable(),
});
export type Answered = z.infer<typeof AnsweredSchema>;

export const QuestionStateSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("open") }),
  AnsweredSchema,
  z.object({ kind: z.literal("withdrawn"), at: Iso, reason: z.string() }),
]);
export type QuestionState = z.infer<typeof QuestionStateSchema>;

export const QuestionSchema = z.object({
  title: z.string().min(1),
  options: z.array(z.object({ key: z.string().min(1), text: z.string() })),
  recommendation: z.string().nullable(),
  state: QuestionStateSchema,
});
export type Question = z.infer<typeof QuestionSchema>;

const envelope = {
  version: z.literal(1),
  id: z.string().regex(MESSAGE_ID),
  from: PartySchema,
  ref: z.string().nullable(),
  inReplyTo: z.string().nullable(),
  sentAt: Iso,
  body: z.string(),
};

export const AgentMessageSchema = z.object({
  ...envelope,
  to: AgentPartySchema,
  question: z.null(),
  // false (`send --fyi`): never wake an idle recipient; its hook mentions the message at its next turn.
  wake: z.boolean().default(true),
  // How the sender named the recipient. "agent" (`send agent:<id>`): only that session reads it.
  // "role": any session with the role on the recipient's host reads it, so a successor picks up
  // what an archived predecessor left unread. Older messages have no field and count as "role".
  via: z.enum(["role", "agent"]).default("role"),
  read: ReadSchema.nullable(),
});
export type AgentMessage = z.infer<typeof AgentMessageSchema>;

export const QuestionMessageSchema = z.object({ ...envelope, to: PersonPartySchema, question: QuestionSchema });

// A question is exactly a message addressed to a person; agents never receive one and people
// never receive anything else.
export const MessageSchema = z.preprocess(
  withLegacyReceipts,
  z.union([AgentMessageSchema, QuestionMessageSchema]),
);
export type Message = z.infer<typeof MessageSchema>;
export type QuestionMessage = Extract<Message, { question: Question }>;
export type AnsweredQuestion = QuestionMessage & { question: Question & { state: Answered } };

// Files written before receipts existed have none. Back then every message, and every delivered
// answer, went whole into the recipient's chat, so those count as read at delivery.
function withLegacyReceipts(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const agentOf = (party: unknown) =>
    isRecord(party) ? String(party.agentId ?? party.role ?? "unknown") : "unknown";
  if (raw.question === null && !("read" in raw)) {
    return { ...raw, read: { at: raw.sentAt, agentId: agentOf(raw.to) } };
  }
  const question = raw.question;
  if (!isRecord(question) || !isRecord(question.state)) return raw;
  const { state } = question;
  if (state.kind !== "answered" || "read" in state) return raw;
  const delivery = isRecord(state.delivery) ? state.delivery : {};
  const read = delivery.kind === "delivered" ? { at: delivery.at, agentId: agentOf(raw.from) } : null;
  return { ...raw, question: { ...question, state: { ...state, read } } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The read receipt a message carries, and the agent it is for: the recipient of a message, the
// asker of an answered question. Null when nothing is waiting to be read by an agent.
export function receiptOf(m: Message): { read: Read | null; reader: AgentParty } | null {
  if (m.question === null) return { read: m.read, reader: m.to };
  const { state } = m.question;
  return state.kind === "answered" && m.from.kind === "agent" ? { read: state.read, reader: m.from } : null;
}

export function isOpenQuestion(message: Message): message is QuestionMessage {
  return message.question !== null && message.question.state.kind === "open";
}

export function partyKey(party: Party): string {
  if (party.kind === "person") return `person:${party.person}`;
  return party.role !== null ? `role:${party.role}` : `agent:${party.agentId}`;
}

// How a party is shown everywhere: a person by name; an agent by its Paseo session title, else its
// role, else its id.
export function partyName(party: Party, people: readonly Person[]): string {
  if (party.kind === "person") return people.find((p) => p.id === party.person)?.name ?? party.person;
  return party.title?.trim() || party.role || party.agentId || "agent";
}

// Session titles change after a message is sent (Paseo names a session from its first turns).
// agent id -> current title, as the daemons report it.
export type Titles = ReadonlyMap<string, string>;

function retitled<P extends Party>(party: P, titles: Titles): P {
  if (party.kind !== "agent" || party.agentId === null) return party;
  const title = titles.get(party.agentId);
  return title === undefined || title === party.title ? party : { ...party, title };
}

// The message as shown: its parties carry their current session titles where known.
export function withTitles<M extends Message>(message: M, titles: Titles): M {
  return { ...message, from: retitled(message.from, titles), to: retitled(message.to, titles) };
}

// The session a viewer can open: the agent's id on a daemon the viewer's app is paired with.
export function openableSession(
  party: Party,
  pairedServerIds: ReadonlySet<string>,
): { agentId: string; serverId: string } | null {
  if (party.kind !== "agent" || party.agentId === null || party.serverId === null) return null;
  return pairedServerIds.has(party.serverId) ? { agentId: party.agentId, serverId: party.serverId } : null;
}

export function agentsIn(messages: readonly Message[]): AgentParty[] {
  return messages.flatMap((m) => [m.from, m.to]).filter((p): p is AgentParty => p.kind === "agent");
}

// What the Inbox screen shows: "all", or the messages of one person or standing agent
// ("person:<id>", "role:<role>"). A standing agent's messages include those of the sessions it
// started.
export const ViewSchema = z.string().regex(/^(all|person:.+|role:.+)$/);

export function inView(message: Message, view: string): boolean {
  if (view === "all") return true;
  return [message.from, message.to].some(
    (p) => partyKey(p) === view || (p.kind === "agent" && p.parentRole !== null && `role:${p.parentRole}` === view),
  );
}

// The setting before views: a list of watched party keys, empty for everyone.
export function viewFromWatched(watched: unknown): string {
  if (!Array.isArray(watched) || watched.length !== 1) return "all";
  const parsed = ViewSchema.safeParse(watched[0]);
  return parsed.success ? parsed.data : "all";
}

export function lastActivity(message: Message): string {
  const state = message.question?.state;
  return state && state.kind !== "open" && state.at > message.sentAt ? state.at : message.sentAt;
}

export const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

// Open questions stay until someone acts on them; everything else drops off after a week.
export function isRecent(message: Message, now: number): boolean {
  return isOpenQuestion(message) || Date.parse(lastActivity(message)) >= now - RECENT_MS;
}

export function newestFirst(a: Message, b: Message): number {
  return lastActivity(b).localeCompare(lastActivity(a));
}

export type PartyEntry = { key: string; label: string };

// The choices besides "all": every person in config order, then every standing agent (one with a
// role) that sent, received or started a session that sent or received a recent message, by
// label so the choices stay put as messages arrive. A role is labelled with its newest session
// title. Sessions without a role are never a choice.
export function partyEntries(messages: readonly Message[], people: readonly Person[]): PartyEntry[] {
  const persons = people.map((person) => ({ key: partyKey({ kind: "person", person: person.id }), label: person.name }));
  const roles = new Map<string, PartyEntry>();
  const parents = new Set<string>();
  for (const message of [...messages].sort(newestFirst)) {
    for (const party of [message.from, message.to]) {
      if (party.kind !== "agent") continue;
      if (party.parentRole !== null) parents.add(party.parentRole);
      const key = partyKey(party);
      if (party.role !== null && !roles.has(key)) roles.set(key, { key, label: partyName(party, people) });
    }
  }
  for (const role of parents) {
    const key = `role:${role}`;
    if (!roles.has(key)) roles.set(key, { key, label: role });
  }
  return [...persons, ...[...roles.values()].sort((a, b) => a.label.localeCompare(b.label))];
}

// The choices to render: the current view stays visible even when nothing recent mentions it.
export function viewChoices(entries: readonly PartyEntry[], view: string): PartyEntry[] {
  if (view === "all" || entries.some((e) => e.key === view)) return [...entries];
  return [...entries, { key: view, label: view.slice(view.indexOf(":") + 1) }];
}
