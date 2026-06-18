import fs from 'node:fs';
import path from 'node:path';
import { CONFIGS_DIR } from './paths.js';
import { listChats } from './lark.js';
import { log } from './log.js';

// ── Centralized configuration layer ───────────────────────────
// Read configs/agents.json / lark.json / kimi.json, merge defaults with the lark/kimi profiles,
// and resolve listen ("all-internal" or an array of aliases) into the actual list of oc_ chats.
// configs only holds "connection / identity / listen scope / wiring"; tokens do not go into configs.

export type Identity = 'user' | 'bot';
export type TriggerMode = 'mention' | 'prefix' | 'all';

// When a response is needed, first add this reaction as a "thinking / answering now" indicator and
// remove it after replying (emoji_type, overridable in configs). Status_PrivateMessage is the
// "thinking" status emoji (Thinking/ThinkingFace are invalid emoji_type values on Feishu).
const DEFAULT_REACTION_EMOJI = 'Status_PrivateMessage';
// While a reply is queued behind another (serial processing), show this "please wait" reaction
// instead; it switches to the thinking reaction once it is this message's turn to be answered.
// OnIt is a confirmed-valid Feishu emoji_type (Coffee was unverified).
const DEFAULT_QUEUED_EMOJI = 'OnIt';

export interface DefaultsConfig {
  lark: string;
  kimi: string;
  pollIntervalMs: number;
  contextSize: number;
  reactionEmoji?: string;
  queuedReactionEmoji?: string;
}

export interface RawAgentConfig {
  enabled?: boolean;
  soul: string;
  workspace?: string;
  identity: Identity;
  lark?: string;
  kimi?: string;
  listen: 'all-internal' | 'all' | string[];
  exclude?: string[];
  capture?: boolean;
  trigger?: TriggerMode;
  triggerPrefix?: string;
  replyPrefix?: string;
  pollIntervalMs?: number;
  contextSize?: number;
  reactionEmoji?: string;
  queuedReactionEmoji?: string;
  /** When true, the agent also responds (not just collects) in external/cross-tenant groups. */
  interactExternal?: boolean;
}

export interface AgentsFile {
  version: number;
  defaults: DefaultsConfig;
  agents: Record<string, RawAgentConfig>;
}

export interface LarkProfile {
  larkProfile: string;
  appId: string;
  tenantKey: string;
  userOpenId: string;
  botOpenId: string;
  botName: string;
}

export interface LarkFile {
  version: number;
  larkRun: string | null;
  profiles: Record<string, LarkProfile>;
  knownInternalChats: Record<string, string>;
  notifyChat: string;
  discovery: { mode: string; refreshMinutes: number };
  event: { key: string };
}

export interface KimiProfile {
  kimiBin: string | null;
  timeoutMs: number;
  sessionScope: 'per-chat' | 'per-message';
  extraArgs: string[];
  /** Inline self-heal retry budget on a recoverable kimi failure (default 1, i.e. up to 2 attempts). */
  maxRetries?: number;
}

export interface KimiFile {
  version: number;
  profiles: Record<string, KimiProfile>;
}

export interface Configs {
  agents: AgentsFile;
  lark: LarkFile;
  kimi: KimiFile;
}

/** A single resolved chat (including its alias and external flag). */
export interface ResolvedChat {
  chatId: string;
  name: string;
  /** Whether this is a cross-tenant external group. */
  external: boolean;
}

/** Resolved agent config: merges defaults, obtains the profile, and resolves listen into a list of oc_ chats. */
export interface ResolvedAgent {
  id: string;
  enabled: boolean;
  soul: string;
  workspace: string;
  identity: Identity;
  larkProfile: string;
  larkProfileName: string;
  larkProfileMeta: LarkProfile;
  kimiProfile: KimiProfile;
  chats: ResolvedChat[];
  /** listen==='all': listen to as many chats as possible (bot applies no whitelist; user scans all chats) */
  listenAll: boolean;
  /** Re-discover the chat list (for the user channel to periodically rescan and pick up newly joined chats) */
  rediscover: () => ResolvedChat[];
  /** Rescan interval (milliseconds, from lark.discovery.refreshMinutes) */
  discoveryRefreshMs: number;
  capture: boolean;
  trigger: TriggerMode;
  triggerPrefix: string;
  replyPrefix: string;
  pollIntervalMs: number;
  contextSize: number;
  /** emoji_type for the "thinking / answering now" reaction (added -> removed after replying) */
  reactionEmoji: string;
  /** emoji_type for the "queued, please wait" reaction shown while a reply waits its turn */
  queuedReactionEmoji: string;
  /** open_id for self-identification under the user identity (used to avoid self-triggering) */
  selfOpenId: string;
  /** Notification chat (chat_id after alias resolution) */
  notifyChatId: string;
  /** When true, the agent also responds (not just collects) in external/cross-tenant groups. */
  interactExternal: boolean;
}

function readJson<T>(file: string): T {
  if (!fs.existsSync(file)) {
    throw new Error(`找不到配置文件：${file}`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

/** Load the three configuration files. */
export function loadConfigs(): Configs {
  return {
    agents: readJson<AgentsFile>(path.join(CONFIGS_DIR, 'agents.json')),
    lark: readJson<LarkFile>(path.join(CONFIGS_DIR, 'lark.json')),
    kimi: readJson<KimiFile>(path.join(CONFIGS_DIR, 'kimi.json')),
  };
}

/** List all agent ids defined in configs. */
export function listAgents(cfg?: Configs): string[] {
  const c = cfg ?? loadConfigs();
  return Object.keys(c.agents.agents);
}

/** Resolve an alias (or a raw oc_ value) into a chat_id; look up the alias in knownInternalChats, and if not found treat it as a chat_id as-is. */
function resolveAlias(lark: LarkFile, alias: string): string {
  return lark.knownInternalChats[alias] ?? alias;
}

/**
 * Resolve listen into the actual list of chats to listen on.
 * - "all": call listChats to get all chats (no internal/external filtering), applying exclude (listen to as many as possible, no cherry-picking).
 * - "all-internal": same as above but keep only internal chats with external===false.
 * - array of aliases: resolve each alias -> chat_id.
 * When "all" / "all-internal" fails, fall back to knownInternalChats (at least the known chats are available).
 */
function resolveListen(
  raw: RawAgentConfig,
  lark: LarkFile,
  larkProfile: string
): ResolvedChat[] {
  if (raw.listen === 'all' || raw.listen === 'all-internal') {
    const internalOnly = raw.listen === 'all-internal';
    const excludeIds = new Set(
      (raw.exclude ?? []).map((a) => resolveAlias(lark, a))
    );
    let chats: ResolvedChat[] = [];
    try {
      chats = listChats(larkProfile)
        .filter((c) => !internalOnly || c.external === false)
        .filter((c) => !excludeIds.has(c.chatId))
        .map((c) => ({ chatId: c.chatId, name: c.name, external: c.external }));
    } catch (e) {
      log.warn(
        `探索群清单失败，改用 knownInternalChats 作为后备：`,
        (e as Error).message
      );
      chats = Object.entries(lark.knownInternalChats)
        .filter(([, id]) => !excludeIds.has(id))
        .map(([name, id]) => ({ chatId: id, name, external: false }));
    }
    return chats;
  }
  // array of aliases — treat as internal by convention
  const aliasToName = new Map<string, string>();
  for (const [name, id] of Object.entries(lark.knownInternalChats)) {
    aliasToName.set(id, name);
  }
  return raw.listen.map((alias) => {
    const chatId = resolveAlias(lark, alias);
    return { chatId, name: aliasToName.get(chatId) ?? alias, external: false };
  });
}

/**
 * Resolve a single agent: merge defaults, obtain the lark/kimi profile, and resolve listen into a list of oc_ chats.
 * "all-internal" calls listChats on the fly to discover and filter by external===false.
 */
export function resolveAgent(agentId: string, cfg?: Configs): ResolvedAgent {
  const c = cfg ?? loadConfigs();
  const raw = c.agents.agents[agentId];
  if (!raw) {
    throw new Error(`找不到 agent【${agentId}】（configs/agents.json）`);
  }
  const defaults = c.agents.defaults;

  const larkProfileName = raw.lark ?? defaults.lark;
  const larkMeta = c.lark.profiles[larkProfileName];
  if (!larkMeta) {
    throw new Error(`找不到 lark profile【${larkProfileName}】（configs/lark.json）`);
  }

  const kimiProfileName = raw.kimi ?? defaults.kimi;
  const kimiProfile = c.kimi.profiles[kimiProfileName];
  if (!kimiProfile) {
    throw new Error(`找不到 kimi profile【${kimiProfileName}】（configs/kimi.json）`);
  }

  const larkProfile = larkMeta.larkProfile;
  const rediscover = (): ResolvedChat[] => resolveListen(raw, c.lark, larkProfile);
  const chats = rediscover();
  const listenAll = raw.listen === 'all';
  const discoveryRefreshMs =
    Math.max(1, c.lark.discovery?.refreshMinutes ?? 10) * 60_000;

  const identity = raw.identity;
  const selfOpenId =
    identity === 'bot' ? larkMeta.botOpenId : larkMeta.userOpenId;
  const notifyChatId = resolveAlias(c.lark, c.lark.notifyChat);

  return {
    id: agentId,
    enabled: raw.enabled ?? false,
    soul: raw.soul,
    workspace: raw.workspace ?? raw.soul,
    identity,
    larkProfile,
    larkProfileName,
    larkProfileMeta: larkMeta,
    kimiProfile,
    chats,
    listenAll,
    rediscover,
    discoveryRefreshMs,
    capture: raw.capture ?? identity === 'user',
    trigger: raw.trigger ?? 'mention',
    triggerPrefix: raw.triggerPrefix ?? '',
    replyPrefix: raw.replyPrefix ?? '',
    pollIntervalMs: raw.pollIntervalMs ?? defaults.pollIntervalMs,
    contextSize: raw.contextSize ?? defaults.contextSize,
    reactionEmoji: raw.reactionEmoji ?? defaults.reactionEmoji ?? DEFAULT_REACTION_EMOJI,
    queuedReactionEmoji:
      raw.queuedReactionEmoji ?? defaults.queuedReactionEmoji ?? DEFAULT_QUEUED_EMOJI,
    selfOpenId,
    notifyChatId,
    interactExternal: raw.interactExternal ?? false,
  };
}
