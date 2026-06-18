#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Agent } from '../core/agent.js';
import { listSouls, soulExists } from '../core/soul.js';
import { CliChannel } from '../channels/cli.js';
import { channelForIdentity } from '../channels/index.js';
import type { Channel } from '../channels/channel.js';
import {
  loadConfigs,
  listAgents,
  resolveAgent,
  type ResolvedAgent,
} from '../core/configs.js';
import { checkAndRecord } from '../core/auth.js';
import { larkTimeToMs, recallMessage } from '../core/lark.js';
import { runSupervisor, readServePid, isAlive } from '../core/supervisor.js';
import { REPO_ROOT, RUNTIME_DIR } from '../core/paths.js';
import { log } from '../core/log.js';
import * as store from '../core/store.js';
import { scanCorruptSessions, quarantineSession } from '../core/kimi-session.js';
import { fireEvent, listEventConfigs, getEventByRef, describeSchedule } from '../core/events.js';

function usage(): void {
  console.log(`agent — SeeAlpha 常驻 agent 框架（kimi-cli + lark-cli）

用法:
  agent cli [soul]                              本地终端机 REPL，直接跟 agent 对话（不碰飞书，有对话记忆）
  agent serve [--only <agentId>] [--quiet]      启动常驻服务（监督者，支持热重启）；--quiet 静默模式：照常采集对话与数据、但不回复任何飞书 p2p/群/@（CLI 不受影响）
  agent update [--pull]                         重新构建并热重启运行中的 serve（--pull 先 git pull）
  agent agents                                  列出 configs 里的 agent 与其 identity / listen / trigger
  agent run <soul> [--channel cli]              本地 REPL 测试（不碰飞书）
  agent ask <soul> <消息...>                    一次性问答（非互动）
  agent souls                                   列出可用的 soul（workspaces/）
  agent backfill                                把 .agent/transcripts/*.jsonl 的旧记录迁移到 SQLite 数据库
  agent backfill-members                        从 logs/*.log 补录历史群成员同步轮次到 member_sync_rounds（仅补 live 记录开始之前）
  agent daily-reset [--floor <n>]               立即执行每日 AP 补底（预设下限 10）
  agent doctor [--fix]                           扫描损坏的 kimi 会话并查看最近错误（--fix 隔离损坏会话）
  agent events                                   列出已定义的事件（含编号、范围、排程）
  agent event <编号|id> [--test] [--to <oc/ou>] [--dry-run]  手动触发一个事件（仅 server 端；--test 只发给操作者本人 P2P；--dry-run 只预览不发送）
  agent unsend <message_id> [--as bot|user]     撤回一条已发送的消息（默认 as bot；事件消息就是 bot 发的）
  agent help                                    显示说明

范例:
  agent cli                                     用默认 soul 开 REPL 对话
  agent cli seealpha                            指定 soul 开 REPL 对话
  agent serve                                   启动所有 enabled agent（常驻、可热重启）
  agent update                                  改完 code 后热重启（serve 不必手动停）
  agent serve --only seealpha-user              只启动指定 agent
  agent ask seealpha "你好"                     一次性问一句
  agent backfill                                迁移旧 JSONL 采集数据到数据库
  agent daily-reset --floor 20                  把余额低于 20 的用户补到 20
  agent events                                  查看事件编号
  agent event 1                                 手动触发 1 号事件（等同 agent event lurker-discovered）
  agent event 1 --test                          只发给操作者本人 P2P（验收用，不发到真实目标群）
`);
}

function getFlag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** worker: read configs → for each enabled agent run an auth check, resolve it, build Agent + channel, and stay resident until a termination signal. */
async function runWorker(only?: string): Promise<void> {
  const cfg = loadConfigs();
  const ids = listAgents(cfg).filter((id) => {
    if (only && id !== only) return false;
    return cfg.agents.agents[id]?.enabled === true;
  });

  if (ids.length === 0) {
    log.error(
      only
        ? `没有可启动的 agent（--only ${only} 未启用或不存在）`
        : '没有任何 enabled 的 agent（请在 configs/agents.json 设置 enabled:true）'
    );
    process.exit(1);
  }

  // Startup cleanup: quarantine any sessions a previous crash / hot-reload left corrupt, so they
  // don't trip --continue on the first message. The background janitor lives in the supervisor and
  // is NOT reloaded by `pnpm agent update`, so doing it here guarantees every worker start is clean.
  try {
    const corrupt = scanCorruptSessions();
    let healed = 0;
    for (const c of corrupt) {
      if (quarantineSession(c.sessionDir)) {
        healed += 1;
        log.warn(`启动清理：隔离损坏会话（orphans=${c.orphans}）${c.sessionDir}`);
      }
    }
    if (healed > 0) log.info(`启动清理：共隔离 ${healed} 个损坏会话（多半是上次重启打断留下的）`);
  } catch (e) {
    log.warn('启动清理失败：', (e as Error).message);
  }

  // Resolve each agent to be started (including listen → oc_ list discovery).
  const resolved: ResolvedAgent[] = ids.map((id) => resolveAgent(id, cfg));

  // Login expiry check: check each lark profile in use once.
  const checkedProfiles = new Set<string>();
  for (const r of resolved) {
    if (checkedProfiles.has(r.larkProfile)) continue;
    checkedProfiles.add(r.larkProfile);
    const result = checkAndRecord(r.larkProfile, r.notifyChatId);
    log.info(
      `auth 检查 profile=${r.larkProfile}：${result.loggedIn ? '已登录' : '未登录'}` +
        (result.refreshExpiresAt ? `，refresh 到期 ${result.refreshExpiresAt}` : '')
    );
  }

  const runs: Promise<void>[] = [];
  for (const r of resolved) {
    log.info(
      `启动 agent【${r.id}】（identity=${r.identity}，soul=${r.soul}，监听 ${r.chats.length} 群，trigger=${r.trigger}）`
    );
    const agent = new Agent(r.workspace, {
      workspace: r.workspace,
      larkProfile: r.larkProfile,
      feishuChatId: r.chats[0]?.chatId,
      kimiProfile: r.kimiProfile,
    });
    const channel = channelForIdentity(r.identity, r);
    runs.push(channel.run(agent));
  }

  await Promise.all(runs);
}

/** Rebuild (tsc); on success notify the running serve supervisor to hot-reload (SIGHUP). */
async function update(argv: string[]): Promise<void> {
  if (argv.includes('--pull')) {
    log.info('git pull --ff-only…');
    try {
      execFileSync('git', ['pull', '--ff-only'], { stdio: 'inherit', cwd: REPO_ROOT });
    } catch {
      log.error('git pull 失败，已中止（未重新构建）。');
      process.exit(1);
    }
  }

  log.info('构建中（pnpm build）…');
  try {
    // Run build with the same package manager (pnpm/npm) that launched this process, to avoid PATH issues.
    const pm = process.env.npm_execpath;
    if (pm) {
      execFileSync(process.execPath, [pm, 'run', 'build'], { stdio: 'inherit', cwd: REPO_ROOT });
    } else {
      execFileSync('pnpm', ['run', 'build'], { stdio: 'inherit', cwd: REPO_ROOT });
    }
  } catch {
    log.error('构建失败，已中止（不重载，运行中的 serve 仍用旧版）。');
    process.exit(1);
  }

  const pid = readServePid();
  if (pid && isAlive(pid)) {
    process.kill(pid, 'SIGHUP');
    log.info(`已通知运行中的 serve（pid=${pid}）热重启，应用新版程序。`);
  } else {
    log.info('构建完成。目前没有运行中的 serve；下次 pnpm agent serve 即用新版。');
  }
}

/**
 * Migrate historical JSONL transcript files from .agent/transcripts/ into the SQLite database.
 * Each file is named <chatId>.jsonl; each line is a JSON object with at minimum
 * message_id and create_time. Skips lines that are already present (INSERT OR IGNORE).
 */
function backfill(): void {
  const transcriptsDir = path.join(RUNTIME_DIR, 'transcripts');
  if (!fs.existsSync(transcriptsDir)) {
    console.log('没有找到 .agent/transcripts/ 目录，无需迁移。');
    return;
  }
  const files = fs.readdirSync(transcriptsDir).filter((f) => f.endsWith('.jsonl'));
  if (files.length === 0) {
    console.log('transcripts/ 目录内没有 .jsonl 文件，无需迁移。');
    return;
  }
  let totalWritten = 0;
  let totalSkipped = 0;
  for (const file of files) {
    const chatId = path.basename(file, '.jsonl');
    store.upsertChat({ chatId, external: false });
    const filePath = path.join(transcriptsDir, file);
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    let written = 0;
    let skipped = 0;
    for (const line of lines) {
      const s = line.trim();
      if (!s) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(s) as Record<string, unknown>;
      } catch {
        skipped += 1;
        continue;
      }
      const messageId = (obj['message_id'] as string | undefined) ?? '';
      if (!messageId) { skipped += 1; continue; }
      const inserted = store.insertMessage({
        messageId,
        chatId,
        senderOpenId: (obj['sender_open_id'] as string | undefined) ?? '',
        senderName: (obj['sender_name'] as string | undefined) ?? '',
        msgType: (obj['msg_type'] as string | undefined) ?? 'text',
        text: (obj['text'] as string | undefined) ?? '',
        mentions: Array.isArray(obj['mentions']) ? (obj['mentions'] as string[]) : [],
        createTime: larkTimeToMs(obj['create_time']),
      });
      if (inserted) { written += 1; } else { skipped += 1; }
    }
    console.log(`  ${file}: 写入 ${written} 条，跳过 ${skipped} 条`);
    totalWritten += written;
    totalSkipped += skipped;
  }
  console.log(`\n迁移完成：共写入 ${totalWritten} 条，跳过 ${totalSkipped} 条。`);
}

/**
 * Reconstruct the member-sync round time-series (member_sync_rounds) from historical log files,
 * for the period BEFORE live recording began. Parses the "群成员同步完成：…" completion lines under
 * logs/*.log (oldest first); each becomes one round. Per-person (open_id, name) detail is left empty
 * (the old logs never carried it). The 离开 (left) count is taken from the completion line when present
 * (new format), else summed from the per-chat "…离开 N（已保留）…" lines emitted just before it.
 *
 * Deduped head-counts can't be read from the old logs, so they're ESTIMATED under an explicit model
 * (assume nobody left historically):
 *   present_distinct = roster_total   (no leavers → distinct present == distinct ever seen)
 *   present_internal = min(current internal head-count, roster_total)   (internal held at today's value)
 *   present_external = roster_total − present_internal                  (all historical growth is external)
 * "current internal head-count" is directoryStats().presentInternal at backfill time.
 *
 * Re-runnable: existing backfill rows are deleted and rebuilt each run (live rows untouched). synced_at
 * is UNIQUE and rounds at/after the earliest live round are skipped, so it never collides with live data.
 */
function backfillMemberRounds(): void {
  const logsDir = path.join(REPO_ROOT, 'logs');
  if (!fs.existsSync(logsDir)) {
    console.log('没有找到 logs/ 目录，无可补录的日志。');
    return;
  }
  const files = fs.readdirSync(logsDir).filter((f) => f.endsWith('.log')).sort();
  if (files.length === 0) {
    console.log('logs/ 目录内没有 .log 文件，无可补录的日志。');
    return;
  }
  // Baseline for the internal-group estimate: today's distinct internal head-count, held constant
  // across all historical rounds (external = roster − internal absorbs the growth).
  const internalBaseline = store.directoryStats().presentInternal;
  // Rebuild backfill rows from scratch so re-runs pick up the current model/baseline (live rows kept).
  const wiped = store.deleteBackfillRounds();
  // Only backfill rounds strictly before the first live-recorded round (when one exists), so we fill
  // history without colliding with or duplicating the rounds the running service already records.
  const liveFrom = store.earliestMemberRoundAt('live');
  const TS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}\b/;
  // Completion line; the 离开 group is optional (only present in the newer log format).
  const DONE = /群成员同步完成：(\d+) 群、在群合计 (\d+) 人、本轮新增 (\d+) 人(?:、离开 (\d+) 人)?、改名 (\d+) 人；名册累计 (\d+) 人/;
  const PER_CHAT = /群成员同步【.*?】：在群 \d+ 人，新增 \d+，离开 (\d+)（已保留），改名 \d+/;

  const tsToUnix = (line: string): number | null => {
    const m = TS.exec(line);
    if (!m) return null;
    const [, y, mo, d, h, mi, s] = m.map(Number);
    return Math.floor(new Date(y, mo - 1, d, h, mi, s).getTime() / 1000);
  };

  let inserted = 0;
  let skipped = 0;
  let pending: Array<{ at: number; left: number }> = []; // per-chat left counts awaiting a completion
  for (const file of files) {
    const lines = fs.readFileSync(path.join(logsDir, file), 'utf8').split('\n');
    for (const line of lines) {
      const at = tsToUnix(line);
      if (at === null) continue;
      const pc = PER_CHAT.exec(line);
      if (pc) {
        pending.push({ at, left: Number(pc[1]) });
        continue;
      }
      const done = DONE.exec(line);
      if (!done) continue;
      const chatCount = Number(done[1]);
      const presentTotal = Number(done[2]);
      const joinedCount = Number(done[3]);
      const leftFromLine = done[4] !== undefined ? Number(done[4]) : null;
      const renamedCount = Number(done[5]);
      const rosterTotal = Number(done[6]);
      // Attribute per-chat left lines within the 2 minutes before this completion; drop older orphans
      // (rounds whose completion line was dropped at DEBUG never reach here, so their left can't leak).
      const recent = pending.filter((p) => p.at >= at - 120 && p.at <= at);
      const leftCount = leftFromLine ?? recent.reduce((sum, p) => sum + p.left, 0);
      pending = [];
      if (liveFrom !== null && at >= liveFrom) { skipped += 1; continue; }
      // Estimated deduped head-counts (see the model in this function's doc comment).
      const presentDistinct = rosterTotal;
      const presentInternal = Math.min(internalBaseline, rosterTotal);
      const presentExternal = presentDistinct - presentInternal;
      const ok = store.recordMemberSyncRound({
        syncedAt: at,
        chatCount,
        presentTotal,
        presentDistinct,
        presentInternal,
        presentExternal,
        joinedCount,
        leftCount,
        renamedCount,
        rosterTotal,
        source: 'backfill',
      });
      if (ok) inserted += 1; else skipped += 1;
    }
  }
  if (wiped > 0) console.log(`已清除旧的补录轮次 ${wiped} 条，按当前模型重建。`);
  console.log(`内部群基准（现在的内部群去重人数）：${internalBaseline} 人；历史内部恒按此值、外部 = 名册累计 − 内部。`);
  console.log(`成员同步轮次补录完成：写入 ${inserted} 轮，跳过 ${skipped} 轮（处于 live 记录区间）。`);
  if (liveFrom !== null) {
    const when = new Date(liveFrom * 1000).toISOString().replace('T', ' ').slice(0, 19);
    console.log(`（live 记录最早从 ${when} 开始，仅补录此之前的历史轮次。）`);
  }
}

/**
 * Diagnose self-heal health: scan our kimi sessions for corruption (orphan tool calls), optionally
 * quarantine them (--fix), and show the most recent failures from the error ledger.
 */
function doctor(argv: string[]): void {
  const fix = argv.includes('--fix');
  console.log('扫描损坏的 kimi 会话（仅 .agent/ 下、本框架自己的会话）…');
  const corrupt = scanCorruptSessions();
  if (corrupt.length === 0) {
    console.log('  没有发现损坏会话。');
  } else {
    for (const c of corrupt) {
      const where = c.workDir || c.sessionDir;
      if (fix) {
        const ok = quarantineSession(c.sessionDir);
        console.log(`  ${ok ? '已隔离' : '隔离失败'}（orphans=${c.orphans}）${where}`);
      } else {
        console.log(`  损坏（orphans=${c.orphans}）${where}`);
      }
    }
    if (!fix) console.log('\n  加上 --fix 可隔离这些会话（可逆，仅改名 + 移除索引行）。');
  }

  const errors = store.recentErrors(15);
  console.log(`\n最近 ${errors.length} 条错误记录：`);
  if (errors.length === 0) {
    console.log('  （暂无）');
  } else {
    for (const e of errors) {
      const when = new Date(e.created_at * 1000).toISOString().replace('T', ' ').slice(0, 19);
      console.log(
        `  ${when}  [${e.corr_id ?? '------'}]  ${e.kind}${e.healed ? '(已自愈)' : ''}  ${e.soul ?? ''}  ${e.summary}`
      );
    }
  }

  const inactive = store.listInactiveChats();
  if (inactive.length > 0) {
    console.log(`\n已停服的群 ${inactive.length} 个（已自动停止轮询与同步）：`);
    for (const d of inactive) {
      const when = new Date(d.inactiveAt * 1000).toISOString().replace('T', ' ').slice(0, 19);
      const reasonZh = d.reason === 'inaccessible' ? '不可访问/被移出' : '已解散(232009)';
      console.log(`  ${when}  [${reasonZh}]  ${d.name || '(无名)'}  ${d.chatId}`);
    }
  }
}

/** List the agents in configs along with their key settings. */
function agentsList(): void {
  const cfg = loadConfigs();
  const ids = listAgents(cfg);
  if (ids.length === 0) {
    console.log('(configs/agents.json 尚无 agent)');
    return;
  }
  for (const id of ids) {
    const raw = cfg.agents.agents[id];
    const listen = Array.isArray(raw.listen) ? raw.listen.join(',') : raw.listen;
    console.log(
      `${id}\t[${raw.enabled ? 'enabled' : 'disabled'}]\t` +
        `identity=${raw.identity}\tlisten=${listen}\ttrigger=${raw.trigger ?? 'mention'}\tcapture=${raw.capture ?? raw.identity === 'user'}`
    );
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    usage();
    return;
  }

  if (cmd === 'agents') {
    agentsList();
    return;
  }

  if (cmd === 'backfill') {
    backfill();
    return;
  }

  if (cmd === 'backfill-members') {
    backfillMemberRounds();
    return;
  }

  if (cmd === 'doctor') {
    doctor(argv);
    return;
  }

  if (cmd === 'events') {
    const list = listEventConfigs();
    if (list.length === 0) {
      console.log('(尚无事件定义)');
    } else {
      console.log('编号\t事件 id\t\t范围\t排程\t标题');
      list.forEach((e, i) => {
        const sch = e.schedule ? describeSchedule(e.schedule) : '手动';
        console.log(`[${i + 1}]\t${e.eventTypeId}\t[${e.scope}]\t${sch}\t${e.title}`);
      });
      console.log('\n手动触发：pnpm agent event <编号|事件id> [--to <oc/ou>] [--actor <ou>]');
    }
    return;
  }

  // Manually fire any event by its number (from `agent events`) or its event id. This is a server-side
  // CLI command only — it is never exposed to chat users or MCP, so triggering stays an operator action.
  if (cmd === 'event' || cmd === 'event-fire') {
    const ref = argv[1] && !argv[1].startsWith('--') ? argv[1] : undefined;
    if (!ref) {
      log.error('用法: agent event <编号|事件id> [--test] [--to <oc_xxx|ou_xxx>] [--actor <ou_xxx>] [--reason <r>] [--profile <p>] [--dry-run]\n      （编号见 agent events；--test 只发给操作者本人 P2P）');
      process.exit(1);
    }
    const cfgEvent = getEventByRef(ref);
    if (!cfgEvent) {
      log.error(`找不到事件【${ref}】。用 agent events 查看可用事件与编号。`);
      process.exit(1);
    }
    // Resolve the lark profile (prefer --profile) and the operator's own open_id (the lark profile's
    // userOpenId) from the first enabled agent — the latter is the --test destination.
    let profile = getFlag(argv, 'profile');
    let operatorOpenId: string | undefined;
    try {
      const cfg = loadConfigs();
      for (const id of listAgents(cfg)) {
        if (cfg.agents.agents[id]?.enabled) {
          const r = resolveAgent(id, cfg);
          if (!profile) profile = r.larkProfile;
          operatorOpenId = r.larkProfileMeta.userOpenId;
          break;
        }
      }
    } catch { /* ignore */ }
    const test = argv.includes('--test');
    const to = getFlag(argv, 'to');
    // --test wins: send only to the operator's own P2P (safe verification, no real group/recipient).
    let target = to ? (to.startsWith('ou_') ? { userId: to } : { chatId: to }) : undefined;
    if (test) {
      if (!operatorOpenId) {
        log.error('--test 需要 lark profile 的 userOpenId（操作者），但未解析到。');
        process.exit(1);
      }
      target = { userId: operatorOpenId };
    }
    const actorOpenId = getFlag(argv, 'actor');
    const reason = getFlag(argv, 'reason') ?? (test ? 'manual_test' : 'manual');
    const dryRun = argv.includes('--dry-run');
    // Manual runs force-fire: bypass schedule timing + probability, and relax prepare() audience gating.
    const modeTag = `${dryRun ? '预览' : '手动触发'}${test ? '（test 模式·仅发给操作者本人 P2P）' : ''}`;
    log.info(`${modeTag}事件【${cfgEvent.eventTypeId}】（强制，不受定时与概率限制）…`);
    const res = await fireEvent(cfgEvent.eventTypeId, { triggerReason: reason, actorOpenId, target, profile, dryRun, force: true });
    if (res.ok && dryRun) {
      console.log('dry-run 完成（未发送、未发 AP）。见上方预览。');
    } else if (res.ok) {
      console.log(`已发送：message_id=${res.messageId ?? '?'}（dispatch=${res.dispatchId}）`);
      if (res.messageId) console.log(`撤回：pnpm agent unsend ${res.messageId}`);
    } else if (res.skipped) {
      console.log(`已跳过：事件【${cfgEvent.eventTypeId}】判定本次无需发送（例如没有符合条件的对象）。`);
    } else {
      console.log(`发送失败：dispatch=${res.dispatchId} error=${res.error ?? '?'}`);
      process.exit(1);
    }
    return;
  }

  // Recall (撤回) a sent message by its message_id. Server-side operator command. Events are bot-sent,
  // so the default identity is bot; pass --as user to recall a user-identity message.
  if (cmd === 'unsend') {
    const messageId = argv[1] && !argv[1].startsWith('--') ? argv[1] : undefined;
    if (!messageId) {
      log.error('用法: agent unsend <message_id> [--as bot|user] [--profile <p>]');
      process.exit(1);
    }
    let profile = getFlag(argv, 'profile');
    if (!profile) {
      try {
        const cfg = loadConfigs();
        for (const id of listAgents(cfg)) {
          if (cfg.agents.agents[id]?.enabled) { profile = resolveAgent(id, cfg).larkProfile; break; }
        }
      } catch { /* ignore */ }
    }
    const as = (getFlag(argv, 'as') as 'bot' | 'user' | undefined) ?? 'bot';
    log.info(`撤回消息【${messageId}】（as ${as}）…`);
    const res = recallMessage(messageId, { as, profile });
    if (res.ok) {
      console.log(`已撤回：${messageId}`);
    } else {
      console.log(`撤回失败：${res.error ?? '?'}`);
      process.exit(1);
    }
    return;
  }

  if (cmd === 'daily-reset') {
    const floorStr = getFlag(argv, 'floor');
    const floor = floorStr !== undefined ? Number(floorStr) : 10;
    if (!Number.isInteger(floor) || floor < 0) {
      log.error('--floor 必须是非负整数');
      process.exit(1);
    }
    const result = store.resetDailyApFloor(floor);
    console.log(`每日 AP 补底完成：补足 ${result.affected} 名用户（下限 ${floor}）`);
    return;
  }

  if (cmd === 'serve') {
    const only = getFlag(argv, 'only');
    // --quiet (静默/观察模式): keep running everything EXCEPT replying to feishu p2p/group/mention —
    // messages are still captured, members synced, data recorded. Propagated to the worker via the
    // AGENT_QUIET env var (the supervisor passes it through on spawn); channels read it from there.
    const quiet = argv.includes('--quiet');
    // AGENT_WORKER=1 means this process was spawned as a child by the supervisor → run the channel directly;
    // otherwise this is a serve invoked directly by the user → act as the supervisor (supporting hot reload).
    if (process.env.AGENT_WORKER) {
      await runWorker(only);
    } else {
      await runSupervisor({ only, quiet });
    }
    return;
  }

  if (cmd === 'update') {
    await update(argv);
    return;
  }

  if (cmd === 'cli') {
    const souls = listSouls();
    // Positional argument is the soul; if omitted use the default (prefer seealpha, otherwise the first available soul).
    const arg = argv[1] && !argv[1].startsWith('--') ? argv[1] : undefined;
    const soul = arg ?? (souls.includes('seealpha') ? 'seealpha' : souls[0]);
    if (!soul || !soulExists(soul)) {
      log.error(
        arg
          ? `找不到 soul【${arg}】。可用：${souls.join(', ') || '(无)'}`
          : `找不到可用的 soul，请先在 workspaces/ 下创建。可用：${souls.join(', ') || '(无)'}`
      );
      process.exit(1);
    }
    const agent = new Agent(soul);
    // Each startup gets a fixed session so this REPL conversation has short-term memory (/reset starts over).
    const session = `cli-${soul}-${process.pid}`;
    const channel: Channel = new CliChannel({ session });
    await channel.run(agent);
    return;
  }

  if (cmd === 'souls') {
    const souls = listSouls();
    console.log(souls.length ? souls.join('\n') : '(尚无 soul，请在 workspaces/ 下创建)');
    return;
  }

  if (cmd === 'ask') {
    const soul = argv[1];
    const message = argv.slice(2).join(' ');
    if (!soul || !soulExists(soul) || !message) {
      log.error('用法: agent ask <soul> <消息...>');
      process.exit(1);
    }
    const agent = new Agent(soul, { journal: false });
    const reply = agent.respond({ message });
    process.stdout.write(reply + '\n');
    return;
  }

  if (cmd === 'run') {
    const soul = argv[1];
    if (!soul || !soulExists(soul)) {
      log.error(`找不到 soul【${soul ?? ''}】。可用：${listSouls().join(', ') || '(无)'}`);
      process.exit(1);
    }
    const channelName = getFlag(argv, 'channel') || 'cli';
    if (channelName !== 'cli') {
      log.error('run 仅支持 --channel cli（飞书请用 agent serve）');
      process.exit(1);
    }
    const agent = new Agent(soul);
    const channel: Channel = new CliChannel();
    await channel.run(agent);
    return;
  }

  log.error(`未知命令【${cmd}】`);
  usage();
  process.exit(1);
}

main().catch((e) => {
  log.error((e as Error).message);
  process.exit(1);
});
