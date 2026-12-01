import type { AgentParty, Titles } from "../shared/message.ts";
import type { Config } from "./config.ts";
import { bundledModule, paseoResources } from "./paseo-app.ts";

export type AgentStatus = "initializing" | "idle" | "running" | "error" | "closed";

export interface AgentSnapshot {
  id: string;
  status?: AgentStatus;
  title?: string | null;
  labels?: Record<string, string>;
  archivedAt?: string | null;
}

// The slice of the CLI's DaemonClient this package uses; tests pass a fake.
export interface HostClient {
  fetchAgents(options: { filter: { labels: Record<string, string> } }): Promise<{ entries: { agent: AgentSnapshot }[] }>;
  fetchAgent(options: { agentId: string }): Promise<{ agent: AgentSnapshot } | null>;
  sendAgentMessage(agentId: string, text: string, options: { activeTurnBehavior: "steer" }): Promise<unknown>;
  // Set once the connection is up; the daemon introduces itself with its server id.
  getLastServerInfoMessage(): { serverId: string } | null;
  close(): Promise<unknown>;
}

// endpoint is a value from config.hosts: "local" or a pairing link.
export type Connect = (endpoint: string) => Promise<HostClient>;

export function paseoConnect(): Connect {
  // Paseo's public packages (@getpaseo/client/node, @getpaseo/server/daemon-control). The CLI's
  // internal dist/utils files moved into hashed chunks in Paseo 0.18 and broke the inbox (1.12).
  type Modules = {
    createHostClient(host: string, options: Record<string, unknown>): HostClient & { connect(): Promise<void> };
    resolvePaseoHome(env: NodeJS.ProcessEnv): string;
    waitForDaemonReady(home: string, options: { timeoutMs: number }): Promise<{ listen: string }>;
    readLocalCredentialForTarget(home: string, host: string): unknown;
    appVersion: string;
  };
  let modules: Promise<Modules> | null = null;
  let legacy: Promise<(endpoint: string) => Promise<HostClient>> | null = null;
  return async (endpoint) => {
    modules ??= (async () => {
      const resources = paseoResources();
      const client = await import(bundledModule(resources, "@getpaseo/client/dist/node/index.js"));
      const daemon = await import(bundledModule(resources, "@getpaseo/server/dist/server/server/daemon-instance.js"));
      const { readFileSync } = await import("node:fs");
      const { fileURLToPath } = await import("node:url");
      const pkg = JSON.parse(readFileSync(fileURLToPath(bundledModule(resources, "@getpaseo/client/package.json")), "utf8"));
      return {
        createHostClient: client.createHostClient,
        resolvePaseoHome: daemon.resolvePaseoHome,
        waitForDaemonReady: daemon.waitForDaemonReady,
        readLocalCredentialForTarget: daemon.readLocalCredentialForTarget,
        appVersion: pkg.version,
      };
    })();
    let loadError: unknown = null;
    const m = await modules.catch((error) => {
      loadError = error;
      return null;
    });
    if (!m) {
      legacy ??= (async () => {
        // Paseo < 0.18: the CLI's own helper, as before. Used only when the public packages are missing.
        const resources = paseoResources();
        const client = await import(bundledModule(resources, "@getpaseo/cli/dist/utils/client.js"));
        const target = await import(bundledModule(resources, "@getpaseo/cli/dist/utils/daemon-target.js"));
        return (endpoint: string) =>
          client.connectToDaemon({ target: target.selectDaemonTarget(endpoint === "local" ? {} : { host: endpoint }) }) as Promise<HostClient>;
      })();
      try {
        return await (await legacy)(endpoint);
      } catch (error) {
        // Neither way worked: report both, the public packages' error first (it is the real cause on 0.18+).
        throw new Error(`${redact(loadError, endpoint)} (CLI fallback: ${redact(error, endpoint)})`);
      }
    }
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const home = m.resolvePaseoHome(process.env);
    let clientId = "paseo-inbox";
    try {
      clientId = readFileSync(join(home, "cli-client-id"), "utf8").trim() || clientId;
    } catch {}
    try {
      const options: Record<string, unknown> = { clientId, clientType: "cli", appVersion: m.appVersion, connectTimeoutMs: 15000, reconnect: { enabled: false } };
      let host = endpoint;
      if (endpoint === "local") {
        host = (await m.waitForDaemonReady(home, { timeoutMs: 15000 })).listen;
        options.localCredential = () => m.readLocalCredentialForTarget(home, host) ?? undefined;
      }
      const client = m.createHostClient(host, options);
      await client.connect();
      return client;
    } catch (error) {
      throw new Error(redact(error, endpoint));
    }
  };
}

// An error message without the endpoint: a pairing link is a secret.
function redact(error: unknown, endpoint: string): string {
  const message = error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
  return message.split(endpoint).join("<host>");
}

// A role several live sessions share (e.g. "task") names no one: picking the first would deliver to
// a session the sender did not mean, so the sender has to name one.
export class SharedRoleError extends Error {
  constructor(label: string, role: string, host: string, agents: readonly AgentSnapshot[]) {
    const ids = agents.map((a) => `agent:${a.id}${a.title ? ` (${a.title})` : ""}`).join(", ");
    super(`${agents.length} sessions on ${host} have ${label}=${role}; send to one of them by id: ${ids}`);
  }
}

// An agent and where it runs: the config host name and that daemon's server id.
export type Located = { host: string; serverId: string | null; agent: AgentSnapshot };

const serverIdOf = (client: HostClient) => client.getLastServerInfoMessage()?.serverId ?? null;

// Paseo labels a session started by another agent (MCP create_agent) with that agent's id. Both
// live on the same daemon.
export const PARENT_LABEL = "paseo.parent-agent-id";

export function createDirectory(config: Config, connect: Connect) {
  async function on<T>(host: string, fn: (client: HostClient) => Promise<T>): Promise<T> {
    const endpoint = config.hosts[host];
    if (endpoint === undefined) throw new Error(`Unknown host ${host}.`);
    const client = await connect(endpoint);
    try {
      return await fn(client);
    } finally {
      await client.close().catch(() => {});
    }
  }

  async function fetchLive(host: string, client: HostClient, agentId: string): Promise<Located | null> {
    const found = await client.fetchAgent({ agentId }).catch(() => null);
    return found && !found.agent.archivedAt ? { host, serverId: serverIdOf(client), agent: found.agent } : null;
  }

  function hostOrder(prefer?: string): string[] {
    const keys = Object.keys(config.hosts);
    const first = prefer && keys.includes(prefer) ? prefer : config.self;
    return [first, ...keys.filter((k) => k !== first)];
  }

  const roleOf = (agent: AgentSnapshot) => agent.labels?.[config.roleLabel]?.trim() || null;

  // The role of the agent that started this one; null when none started it, or it cannot be found.
  async function parentRole(located: Located): Promise<string | null> {
    const parentId = located.agent.labels?.[PARENT_LABEL]?.trim();
    if (!parentId) return null;
    const parent = await on(located.host, (client) => client.fetchAgent({ agentId: parentId })).catch(() => null);
    return parent ? roleOf(parent.agent) : null;
  }

  // The live sessions with this role on a host.
  async function holders(host: string, role: string): Promise<{ serverId: string | null; live: AgentSnapshot[] }> {
    return on(host, async (client) => {
      const { entries } = await client.fetchAgents({ filter: { labels: { [config.roleLabel]: role } } });
      const live = entries.map((e) => e.agent).filter((a) => !a.archivedAt && a.labels?.[config.roleLabel] === role);
      return { serverId: serverIdOf(client), live };
    });
  }

  // A role held by several live sessions on a host (e.g. "task") names none of them, so it is not
  // recorded: messages, answers and reply hints then go by the session id alone.
  async function soleRole(agent: AgentSnapshot, host: string): Promise<string | null> {
    const role = roleOf(agent);
    if (role === null) return null;
    const { live } = await holders(host, role).catch(() => ({ live: [agent] }));
    return live.length > 1 ? null : role;
  }

  async function party(located: Located): Promise<AgentParty> {
    const { agent, host, serverId } = located;
    return {
      kind: "agent",
      role: await soleRole(agent, host),
      agentId: agent.id,
      title: agent.title ?? null,
      host,
      parentRole: await parentRole(located),
      serverId,
    };
  }

  return {
    on,
    party,

    async findRole(role: string): Promise<Located> {
      const unreachable: string[] = [];
      for (const host of hostOrder()) {
        try {
          const { serverId, live } = await holders(host, role);
          if (live.length > 1) throw new SharedRoleError(config.roleLabel, role, host, live);
          if (live.length === 1) return { host, serverId, agent: live[0] as AgentSnapshot };
        } catch (error) {
          if (error instanceof SharedRoleError) throw error;
          unreachable.push(`${host} (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      const suffix = unreachable.length ? `; unreachable: ${unreachable.join(", ")}` : "";
      throw new Error(`No agent with ${config.roleLabel}=${role} on any host${suffix}`);
    },

    async findAgent(agentId: string, preferHost?: string): Promise<Located | null> {
      for (const host of hostOrder(preferHost)) {
        const found = await on(host, (client) => fetchLive(host, client, agentId)).catch(() => null);
        if (found) return found;
      }
      return null;
    },

    async self(agentId: string): Promise<Located | null> {
      return on(config.self, (client) => fetchLive(config.self, client, agentId));
    },

    // The current session titles of these agents, one connection per host. Agents on hosts that
    // cannot be reached are left out.
    async titles(agents: readonly AgentParty[]): Promise<Titles> {
      const byHost = new Map<string, Set<string>>();
      for (const { host, agentId } of agents) {
        if (agentId === null || !(host in config.hosts)) continue;
        byHost.set(host, (byHost.get(host) ?? new Set()).add(agentId));
      }
      const found = new Map<string, string>();
      await Promise.all(
        [...byHost].map(([host, ids]) =>
          on(host, async (client) => {
            for (const agentId of ids) {
              const title = (await client.fetchAgent({ agentId }).catch(() => null))?.agent.title?.trim();
              if (title) found.set(agentId, title);
            }
          }).catch(() => {}),
        ),
      );
      return found;
    },

    steer(located: Located, text: string): Promise<unknown> {
      return on(located.host, (client) => client.sendAgentMessage(located.agent.id, text, { activeTurnBehavior: "steer" }));
    },
  };
}

export type Directory = ReturnType<typeof createDirectory>;

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
