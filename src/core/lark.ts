import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { resolveLarkRun } from './paths.js';

// ── lark-cli wrapper (Feishu official CLI, dual user/bot identity) ─────────────────
// Run run.js directly via node to avoid the Windows .cmd shim and Chinese/emoji argument encoding issues.
// Identity = profile = app = enterprise: always pass --profile for SeeDAO, otherwise it falls back to the old app and gets blocked.
// All send/receive functions also accept and forward profile (larkExec inserts --profile at the front of args).

const MAX_BUFFER = 20 * 1024 * 1024;

export interface LarkMessage {
  messageId: string;
  position: number;
  content: string;
  msgType: string;
  createTime: string;
  sender: Record<string, unknown>;
  /** Targets that were @-mentioned (open_id list), used for mention-trigger detection */
  mentions: string[];
  /** Sender display name (for collection; absent from list API responses, so often empty) */
  senderName: string;
  /** Sender open_id extracted from sender.id when sender.id_type === 'open_id' */
  senderOpenId: string;
  /** Raw sender.id_type value */
  senderIdType?: string;
  /** Raw sender.sender_type value (e.g. 'user', 'app') */
  senderType?: string;
  /** Raw sender.tenant_key value */
  senderTenantKey?: string;
  /** Thread identifier for threaded messages */
  threadId?: string;
  /** Position of this message within its thread */
  threadMessagePosition?: number;
}

/** Single chat entry from internal-group discovery results. */
export interface LarkChat {
  chatId: string;
  name: string;
  /** Whether it is an external group (external=true means a cross-tenant external group) */
  external: boolean;
}

export interface LarkExecOptions {
  /** lark-cli global profile name (maps to enterprise/identity), inserted as --profile at the front of args */
  profile?: string;
}

function larkExec(args: string[], opts: LarkExecOptions = {}): any {
  const run = resolveLarkRun();
  if (!run) {
    throw new Error(
      '找不到 lark-cli 的 run.js。请 npm i -g @larksuite/cli 或设置环境变量 LARK_RUN。'
    );
  }
  const finalArgs = opts.profile ? ['--profile', opts.profile, ...args] : args;
  let stdout: string;
  try {
    // stdio: pipe stdout AND stderr so we CAPTURE them (read below) rather than letting Node forward
    // the child's stderr straight to our own stderr — lark-cli prints its full error envelope (e.g. a
    // 232009 "chat dissolved") to stderr, which would otherwise leak to the console/log on every failed
    // call, regardless of how we handle the error. We still parse err.stdout/err.stderr in the catch.
    stdout = execFileSync('node', [run, ...finalArgs], {
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    stdout = (err.stdout || '') + (err.stderr || '');
    if (!stdout) throw e;
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return { ok: false, raw: stdout };
  }
}

export function authStatus(profile?: string): any {
  return larkExec(['auth', 'status'], { profile });
}

/**
 * Fetch the display name of a Feishu user by their open_id.
 * Uses the user identity (--as user) because the bot identity cannot retrieve names from the contact API.
 * Returns an empty string when the name is unavailable or the call fails; never throws.
 */
export function getUserName(openId: string, profile?: string): string {
  try {
    const res = larkExec(
      ['contact', '+get-user', '--user-id', openId, '--user-id-type', 'open_id', '--as', 'user', '--format', 'json'],
      { profile }
    );
    const name = res?.data?.user?.name;
    return typeof name === 'string' ? name : '';
  } catch {
    return '';
  }
}

/**
 * Fetch a chat's member roster as an open_id -> display-name map, paging until exhausted. Unlike the
 * contact API, this returns names for CROSS-TENANT/EXTERNAL members too (their display name within
 * the shared group), which is the only way to name external lurkers. Native command -> success is
 * code===0. Best-effort for transient/partial failures: returns whatever it gathered (empty map),
 * never throws. The ONE exception is a definitive "chat gone / we're not in it" error (dissolved 232009,
 * kicked out, no permission): that is THROWN as a LarkApiError so callers can stand the chat down,
 * instead of being silently swallowed into an empty roster and re-polled forever.
 */
export function listChatMembers(chatId: string, opts: { profile?: string } = {}): Map<string, string> {
  const out = new Map<string, string>();
  let pageToken = '';
  for (let page = 0; page < 20; page++) {
    // Safety cap: 20 pages * 100 = 2000 members.
    const params: Record<string, unknown> = { chat_id: chatId, member_id_type: 'open_id', page_size: 100 };
    if (pageToken) params.page_token = pageToken;
    let res: any;
    try {
      res = larkExec(
        ['im', 'chat.members', 'get', '--params', JSON.stringify(params), '--as', 'user', '--format', 'json'],
        { profile: opts.profile }
      );
    } catch {
      break; // transport blip (CLI produced no output) → return what we have so far
    }
    if (res?.code !== 0) {
      // Surface a permanent "chat gone / inaccessible" so the caller can stop servicing this chat;
      // swallow everything else (transient blip / partial page) and return what we gathered.
      const apiErr = new LarkApiError('读取群成员失败', res);
      if (isChatGoneError(apiErr) || isChatInaccessibleError(apiErr)) throw apiErr;
      break;
    }
    const items: any[] = res.data?.items ?? [];
    for (const it of items) {
      const id = it?.member_id;
      const name = it?.name;
      if (typeof id === 'string' && typeof name === 'string' && name) out.set(id, name);
    }
    const next = res.data?.page_token ?? '';
    if (res.data?.has_more === true && next) pageToken = next;
    else break;
  }
  return out;
}

export function isLoggedIn(profile?: string): boolean {
  const auth = authStatus(profile);
  const user = auth?.identities?.user;
  return !!(user && (user.available || user.status === 'ready'));
}

/** Extract the open_id list of @-mentioned targets from a raw message object. */
function extractMentions(m: any): string[] {
  const raw: any[] = Array.isArray(m?.mentions) ? m.mentions : [];
  const ids: string[] = [];
  for (const mention of raw) {
    const id = mention?.id?.open_id ?? mention?.open_id ?? mention?.id;
    if (typeof id === 'string') ids.push(id);
  }
  return ids;
}

/** Extract the display name from a sender object (for collection; try to obtain a readable name). */
function extractSenderName(sender: any): string {
  if (!sender || typeof sender !== 'object') return '';
  return (
    sender.sender_name ??
    sender.name ??
    sender.user_name ??
    sender.sender_id?.name ??
    ''
  );
}

/**
 * Extract sender identity fields from a raw sender object.
 * The list API returns { id, id_type, sender_type, tenant_key }; the open_id is in
 * sender.id only when id_type === 'open_id'.
 */
function extractSenderFields(sender: any): {
  senderOpenId: string;
  senderIdType?: string;
  senderType?: string;
  senderTenantKey?: string;
} {
  if (!sender || typeof sender !== 'object') {
    return { senderOpenId: '' };
  }
  const idType: string | undefined = sender.id_type;
  const openId = idType === 'open_id' && typeof sender.id === 'string' ? sender.id : '';
  return {
    senderOpenId: openId,
    senderIdType: idType,
    senderType: typeof sender.sender_type === 'string' ? sender.sender_type : undefined,
    senderTenantKey: typeof sender.tenant_key === 'string' ? sender.tenant_key : undefined,
  };
}

/** Normalize a positive epoch to milliseconds (values that look like seconds are scaled up). */
function normalizeEpochMs(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n < 1e12 ? n * 1000 : n);
}

/**
 * Convert a message timestamp to epoch milliseconds. Accepts a numeric epoch (seconds or
 * milliseconds) or a formatted "YYYY-MM-DD HH:MM" string; returns 0 when unparseable.
 */
export function larkTimeToMs(raw: unknown): number {
  if (raw == null) return 0;
  if (typeof raw === 'number') return normalizeEpochMs(raw);
  const s = String(raw).trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return normalizeEpochMs(Number(s));
  const t = Date.parse(s.includes('T') ? s : s.replace(' ', 'T'));
  return Number.isFinite(t) ? t : 0;
}

/**
 * Decide whether a failed lark read response is a *transient* server-side blip (self-heals on the
 * next poll) rather than a stable condition. Feishu code 2200 is the generic "Internal Error"
 * (a 5xx-equivalent that comes and goes); a non-JSON `raw` body means the CLI itself crashed or
 * timed out before producing a result. Stable failures — dissolved chat, removed from chat, missing
 * permission, bad chat_id — are NOT transient and must surface and back off instead of being retried
 * blindly. Renames are never an error here: chat_id is immutable, so reads keep working across them.
 */
export function isTransientLarkError(res: any): boolean {
  if (!res || res.ok !== false) return false;
  if (typeof res.raw === 'string') return true; // CLI crash / non-JSON output → transport blip
  if (res.error?.code === 2200) return true; // Feishu generic server-side Internal Error
  const msg = String(res.error?.message ?? '').toLowerCase();
  return /internal error|timeout|timed out|temporar|try again|rate limit|too many request/.test(msg);
}

/**
 * Error raised by lark read calls, carrying the structured fields a caller needs to react: the
 * Feishu error code / subtype / log_id (for cross-referencing in the open platform) and a
 * `retryable` flag derived from {@link isTransientLarkError}. The message stays human-readable
 * ("读取消息失败：Internal Error") so existing `(e as Error).message` logging is unchanged.
 */
export class LarkApiError extends Error {
  readonly code?: number;
  readonly subtype?: string;
  readonly logId?: string;
  readonly retryable: boolean;
  constructor(action: string, res: any) {
    const detail =
      res?.error?.message ?? (typeof res?.raw === 'string' ? '响应解析失败' : JSON.stringify(res));
    super(`${action}：${detail}`);
    this.name = 'LarkApiError';
    this.code = typeof res?.error?.code === 'number' ? res.error.code : undefined;
    this.subtype = typeof res?.error?.subtype === 'string' ? res.error.subtype : undefined;
    this.logId = typeof res?.error?.log_id === 'string' ? res.error.log_id : undefined;
    this.retryable = isTransientLarkError(res);
  }
}

/**
 * Feishu error codes that mean a chat is permanently GONE for us — retrying will never succeed, so the
 * caller should stop polling/syncing it rather than back off and keep trying forever:
 *   232009 — the chat has already been dissolved (群已解散).
 * Add sibling "no longer a member / chat not found" codes here as they're confirmed in the wild.
 */
const CHAT_GONE_CODES = new Set<number>([232009]);

/**
 * Whether an error means the target chat is permanently gone (dissolved / disbanded), as opposed to a
 * transient blip ({@link isTransientLarkError}) or a normal stable error. Code-based first (robust),
 * with a tight message fallback for envelopes that omit the numeric code.
 */
export function isChatGoneError(e: unknown): boolean {
  if (!(e instanceof LarkApiError)) return false;
  if (e.code != null && CHAT_GONE_CODES.has(e.code)) return true;
  return /dissolved|disbanded/i.test(e.message);
}

/**
 * Whether an error means we currently can't access the chat — typically because the bot/user was
 * removed from it or lost permission (e.g. Feishu "Bot/User can NOT be out of the chat."). UNLIKE a
 * dissolved chat this is POSSIBLY recoverable (we may be re-added), so callers should stand down only
 * after it persists (several consecutive occurrences), not on the first hit. Message-pattern based,
 * since the numeric codes vary across the read/member/send APIs; the conservative gate guards against
 * the occasional odd-worded transient. A dissolved chat ({@link isChatGoneError}) is NOT counted here.
 */
export function isChatInaccessibleError(e: unknown): boolean {
  if (!(e instanceof LarkApiError)) return false;
  if (isChatGoneError(e)) return false; // dissolved is its own (permanent) category
  return /not in (the )?(chat|group)|out of the chat|bot.*not in|no permission|permission denied|forbidden|not authoriz|no access|invalid.*receive_id/i.test(
    e.message
  );
}

export function listMessages(
  chatId: string,
  opts: { pageSize?: number; sort?: 'asc' | 'desc'; profile?: string } = {}
): LarkMessage[] {
  const res = larkExec(
    [
      'im',
      '+chat-messages-list',
      '--chat-id',
      chatId,
      '--page-size',
      String(opts.pageSize ?? 20),
      '--sort',
      opts.sort ?? 'desc',
      '--no-reactions',
      '--format',
      'json',
    ],
    { profile: opts.profile }
  );
  if (!res.ok) {
    throw new LarkApiError('读取消息失败', res);
  }
  const items: any[] = res.data?.messages ?? [];
  return items.map((m) => {
    const senderFields = extractSenderFields(m.sender);
    return {
      messageId: m.message_id,
      position: Number.parseInt(m.message_position, 10),
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      msgType: m.msg_type,
      createTime: m.create_time,
      sender: m.sender ?? {},
      mentions: extractMentions(m),
      senderName: extractSenderName(m.sender),
      senderOpenId: senderFields.senderOpenId,
      senderIdType: senderFields.senderIdType,
      senderType: senderFields.senderType,
      senderTenantKey: senderFields.senderTenantKey,
      threadId: typeof m.thread_id === 'string' ? m.thread_id : undefined,
      threadMessagePosition: m.thread_message_position != null
        ? Number(m.thread_message_position)
        : undefined,
    };
  });
}

/**
 * Discover "all groups" visible to the current account (as the user identity), automatically paging until
 * has_more=false, returning each group's chatId / name / external flag. The caller can filter as needed
 * (e.g. keep only internal groups where external===false).
 * +chat-list caps at 100 per page, so it exhausts pages one by one via page_token.
 */
export function listChats(profile?: string): LarkChat[] {
  const out: LarkChat[] = [];
  let pageToken = '';
  for (let page = 0; page < 100; page++) {
    // Safety cap: at most 100 pages (10,000 groups in theory), to avoid infinite paging on anomalies
    const args = ['im', '+chat-list', '--as', 'user', '--page-size', '100', '--format', 'json'];
    if (pageToken) args.push('--page-token', pageToken);
    const res = larkExec(args, { profile });
    if (!res.ok) {
      throw new LarkApiError('读取群清单失败', res);
    }
    const items: any[] = res.data?.chats ?? res.data?.items ?? res.data?.list ?? [];
    for (const c of items) {
      out.push({
        chatId: c.chat_id ?? c.chatId ?? '',
        name: c.name ?? c.chat_name ?? '',
        external: parseExternal(c),
      });
    }
    const next = res.data?.page_token ?? res.data?.pageToken ?? '';
    if (res.data?.has_more === true && next) {
      pageToken = next;
    } else {
      break;
    }
  }
  return out;
}

/** Decide internal vs. external from a group object: the external flag takes priority, otherwise infer from the tenant tag. */
function parseExternal(c: any): boolean {
  if (typeof c?.external === 'boolean') return c.external;
  if (typeof c?.is_external === 'boolean') return c.is_external;
  // Some responses mark it as a string INT / EXT or chat_mode; when undeterminable, conservatively treat as internal (external=false).
  const tag = (c?.tenant_tag ?? c?.scope ?? '').toString().toUpperCase();
  if (tag === 'EXT' || tag === 'EXTERNAL') return true;
  return false;
}

export function sendText(
  target: { chatId?: string; userId?: string },
  text: string,
  opts: { as?: 'user' | 'bot'; profile?: string } = {}
): { ok: boolean; messageId?: string } {
  const idArgs = target.chatId
    ? ['--chat-id', target.chatId]
    : ['--user-id', target.userId as string];
  const asArgs = opts.as ? ['--as', opts.as] : [];
  const res = larkExec(
    [
      'im',
      '+messages-send',
      ...idArgs,
      ...asArgs,
      '--text',
      text,
      '--format',
      'json',
    ],
    { profile: opts.profile }
  );
  if (!res.ok) {
    throw new Error(`发送消息失败：${res.error?.message ?? JSON.stringify(res)}`);
  }
  return { ok: true, messageId: res.data?.message_id };
}

/**
 * Upload a local image file to Feishu (bot identity only) and return its image_key (img_xxx),
 * or null on failure. Used by the event system to send rendered images.
 * Invocation: `im images create --data '{"image_type":"message"}' --file image=<path> --as bot`.
 */
export function uploadImage(filePath: string, opts: { profile?: string } = {}): string | null {
  // lark-cli sandboxes --file to a cwd-relative path (absolute paths are rejected with
  // "cannot open file"). Convert to a path relative to the process cwd before passing.
  const rel = path.isAbsolute(filePath) ? path.relative(process.cwd(), filePath) : filePath;
  const res = larkExec(
    [
      'im',
      'images',
      'create',
      '--data',
      JSON.stringify({ image_type: 'message' }),
      '--file',
      `image=${rel}`,
      '--as',
      'bot',
      '--format',
      'json',
    ],
    { profile: opts.profile }
  );
  if (res?.code === 0 && res.data?.image_key) return res.data.image_key as string;
  return null;
}

/** A single element inside a Feishu "post" (rich-text) paragraph. */
export type PostElement =
  | { tag: 'text'; text: string }
  | { tag: 'md'; text: string }
  | { tag: 'at'; user_id: string; user_name?: string }
  | { tag: 'img'; image_key: string };

/**
 * Send a Feishu "post" (rich-text) message — one cohesive message (one message_id, so reactions can
 * later be tallied on it). `content` is an array of paragraphs; each paragraph an array of elements
 * (text / markdown / @-mention / image), letting an event mix an image, blank lines and an @-mention
 * in a single message. Send to a group (target.chatId) or P2P (target.userId = open_id).
 */
export function sendPost(
  target: { chatId?: string; userId?: string },
  post: { title?: string; content: PostElement[][] },
  opts: { as?: 'user' | 'bot'; profile?: string } = {}
): { ok: boolean; messageId?: string } {
  const idArgs = target.chatId
    ? ['--chat-id', target.chatId]
    : ['--user-id', target.userId as string];
  const asArgs = opts.as ? ['--as', opts.as] : ['--as', 'bot'];
  const body = { zh_cn: { title: post.title ?? '', content: post.content } };
  const res = larkExec(
    [
      'im',
      '+messages-send',
      ...idArgs,
      '--msg-type',
      'post',
      '--content',
      JSON.stringify(body),
      ...asArgs,
      '--format',
      'json',
    ],
    { profile: opts.profile }
  );
  if (!res?.ok) {
    throw new Error(`发送 post 消息失败：${res?.error?.message ?? JSON.stringify(res)}`);
  }
  return { ok: true, messageId: res.data?.message_id };
}

/**
 * Reply to an existing message (via +messages-reply, requires an om_ message ID).
 * When inThread=true, the reply goes into the thread stream the original message belongs to: in a topic group
 * (topic mode) this avoids being treated as a new topic and the reply appears in the original thread; in a
 * regular group it becomes an in-thread reply to that message.
 */
export function replyText(
  messageId: string,
  text: string,
  opts: { as?: 'user' | 'bot'; profile?: string; inThread?: boolean } = {}
): { ok: boolean; messageId?: string } {
  const asArgs = opts.as ? ['--as', opts.as] : [];
  const threadArgs = opts.inThread ? ['--reply-in-thread'] : [];
  const res = larkExec(
    [
      'im',
      '+messages-reply',
      '--message-id',
      messageId,
      ...threadArgs,
      ...asArgs,
      '--text',
      text,
      '--format',
      'json',
    ],
    { profile: opts.profile }
  );
  if (!res.ok) {
    throw new Error(`回复消息失败：${res.error?.message ?? JSON.stringify(res)}`);
  }
  return { ok: true, messageId: res.data?.message_id };
}

/**
 * Recall (撤回) a previously sent message by its message_id. Native command (success = code===0). A
 * message can only be recalled by its sender, so use the identity that sent it (events are bot-sent,
 * so `as` defaults to 'bot'). Returns { ok, error } rather than throwing, so callers can report.
 */
export function recallMessage(
  messageId: string,
  opts: { as?: 'user' | 'bot'; profile?: string } = {}
): { ok: boolean; error?: string } {
  const asArgs = ['--as', opts.as ?? 'bot'];
  const res = larkExec(
    ['im', 'messages', 'delete', '--message-id', messageId, ...asArgs, '--yes', '--format', 'json'],
    { profile: opts.profile }
  );
  if (res?.code === 0) return { ok: true };
  return { ok: false, error: res?.error?.message ?? res?.msg ?? JSON.stringify(res) };
}

// reactions is a native OpenAPI command whose response envelope is { code: 0, data: {...} } (different from
// the { ok: true } of +messages-*), so success is determined by code===0.

/**
 * Add an emoji reaction to a message as a visual "processing / thinking" indicator, returning the reaction_id
 * for later removal. This is best-effort: when the permission is not enabled or emoji_type is invalid it returns
 * null instead of throwing, so the reply flow is unaffected.
 */
export function addReaction(
  messageId: string,
  emojiType: string,
  opts: { as?: 'user' | 'bot'; profile?: string } = {}
): string | null {
  const asArgs = opts.as ? ['--as', opts.as] : [];
  const res = larkExec(
    [
      'im',
      'reactions',
      'create',
      '--params',
      JSON.stringify({ message_id: messageId }),
      '--data',
      JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
      ...asArgs,
      '--format',
      'json',
    ],
    { profile: opts.profile }
  );
  if (res?.code === 0 && res.data?.reaction_id) return res.data.reaction_id;
  return null;
}

/** Remove a previously added emoji reaction (by reaction_id); can only remove ones you added. Returns false on failure, does not throw. */
export function removeReaction(
  messageId: string,
  reactionId: string,
  opts: { as?: 'user' | 'bot'; profile?: string } = {}
): boolean {
  const asArgs = opts.as ? ['--as', opts.as] : [];
  const res = larkExec(
    [
      'im',
      'reactions',
      'delete',
      '--params',
      JSON.stringify({ message_id: messageId, reaction_id: reactionId }),
      ...asArgs,
      '--format',
      'json',
    ],
    { profile: opts.profile }
  );
  return res?.code === 0;
}

/** Control handle for consumeEvents: can shut down the long-lived connection subprocess. */
export interface EventConsumer {
  /** End the long-lived connection */
  stop(): void;
  /** Get the current subprocess (for the caller to monitor) */
  child(): ChildProcess | undefined;
}

// Long-connection reconnect backoff: base interval, upper limit, and the minimum lifetime to be "considered a stable connection".
const BASE_BACKOFF_MS = 3000;
const MAX_BACKOFF_MS = 60000;
const STABLE_MS = 5000;

/** Interpret lark-cli error reports (ok:false objects) from the event subprocess stderr, extracting a readable message and fix hint. */
function parseConsumeError(stderr: string): { message: string; hint?: string } | null {
  const trimmed = stderr.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    if (obj && obj.ok === false && obj.error) {
      return { message: obj.error.message ?? '未知错误', hint: obj.error.hint };
    }
  } catch {
    /* Not a single JSON object; fall back to string matching */
  }
  const m = trimmed.match(/"message"\s*:\s*"([^"]+)"/);
  if (m) {
    const h = trimmed.match(/"hint"\s*:\s*"([^"]+)"/);
    return { message: m[1], hint: h ? h[1] : undefined };
  }
  return null;
}

/**
 * Wrap the bot long-lived connection: spawn `event consume <key> --as bot` (with profile),
 * keeping stdin as a pipe (event consume treats closing stdin as a stop signal),
 * parse JSON line by line and pass it to onEvent. On connection failure, print the specific error and reconnect
 * with exponential backoff. Returns a stoppable handle.
 */
export function consumeEvents(
  profile: string | undefined,
  onEvent: (ev: Record<string, any>) => void,
  opts: { eventKey?: string } = {}
): EventConsumer {
  const run = resolveLarkRun();
  if (!run) {
    throw new Error('找不到 lark-cli run.js（npm i -g @larksuite/cli 或设 LARK_RUN）');
  }
  const eventKey = opts.eventKey ?? 'im.message.receive_v1';
  let running = true;
  let child: ChildProcess | undefined;
  let backoffMs = BASE_BACKOFF_MS;

  const start = (): void => {
    const profileArgs = profile ? ['--profile', profile] : [];
    const startedAt = Date.now();
    let stderrBuf = '';
    child = spawn(
      process.execPath,
      [run, ...profileArgs, 'event', 'consume', eventKey, '--as', 'bot'],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );

    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        const s = line.trim();
        if (!s.startsWith('{')) return; // Skip non-JSON info lines
        let ev: Record<string, any>;
        try {
          ev = JSON.parse(s);
        } catch {
          return;
        }
        backoffMs = BASE_BACKOFF_MS; // Reset backoff once an event is successfully received
        onEvent(ev);
      });
    }
    // Both info and errors from the event subprocess go through stderr (including ok:false subscription/permission validation errors);
    // accumulate first, then interpret it as a whole when the subprocess exits, printing the real error message and fix hint.
    child.stderr?.on('data', (d: Buffer) => {
      stderrBuf += d.toString();
    });
    child.on('exit', (code) => {
      if (!running) return;
      const errInfo = parseConsumeError(stderrBuf);
      if (errInfo) {
        process.stderr.write(`事件连接失败（${eventKey}）：${errInfo.message}\n`);
        if (errInfo.hint) process.stderr.write(`  提示：${errInfo.hint}\n`);
      } else if (code) {
        process.stderr.write(`事件连接结束（code=${code}）\n`);
      }
      // Fast failures (usually subscription/permission issues that reconnecting won't fix) use exponential backoff to avoid flooding every 3 seconds;
      // if a connection that was stable for a while then drops, reconnect quickly using the base interval.
      if (Date.now() - startedAt < STABLE_MS) {
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      } else {
        backoffMs = BASE_BACKOFF_MS;
      }
      process.stderr.write(`  ${Math.round(backoffMs / 1000)} 秒后重连…\n`);
      setTimeout(start, backoffMs);
    });
  };

  start();

  return {
    stop(): void {
      running = false;
      child?.kill();
    },
    child(): ChildProcess | undefined {
      return child;
    },
  };
}
