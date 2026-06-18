import fs from 'node:fs';
import path from 'node:path';
import { SOULS_DIR } from './paths.js';
import { memoryContext } from './memory.js';

// ── Soul persona assembler ───────────────────────────────────────────
// Read the standard persona files under workspaces/<name>/, assemble them into a single system
// prompt in a fixed order. kimi-code has no --agent-file flag: the caller writes this markdown to a
// project-local .kimi-code/AGENTS.md, which kimi-code loads as the agent's instructions.

// Standard persona assembly order
const SOUL_FILES = [
  'IDENTITY.md', // name, role, emoji
  'SOUL.md', // personality, core values
  'AGENTS.md', // work rules, safety boundaries
  'TOOLS.md', // tools/environment settings
  'USER.md', // user data
  'BOOT.md', // boot instructions
  'HEARTBEAT.md', // background task list
];

export interface AssembledSoul {
  /** soul name */
  name: string;
  /** Assembled system prompt (markdown), to be written as the agent's .kimi-code/AGENTS.md */
  systemPrompt: string;
}

function soulDir(name: string): string {
  return path.join(SOULS_DIR, name);
}

export function soulExists(name: string): boolean {
  return fs.existsSync(soulDir(name));
}

export function listSouls(): string[] {
  if (!fs.existsSync(SOULS_DIR)) return [];
  return fs
    .readdirSync(SOULS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
}

/**
 * Assemble a soul: read persona files + inject memory → return the system prompt markdown.
 * The caller materializes it as the agent's .kimi-code/AGENTS.md.
 */
export function assembleSoul(name: string): AssembledSoul {
  const dir = soulDir(name);
  if (!fs.existsSync(dir)) {
    throw new Error(`找不到 soul：${name}（预期目录 ${dir}）`);
  }

  const sections: string[] = [];
  for (const file of SOUL_FILES) {
    const p = path.join(dir, file);
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf8').trim();
      if (content) sections.push(content);
    }
  }
  if (sections.length === 0) {
    throw new Error(`soul ${name} 没有任何人格档（IDENTITY.md / SOUL.md ...）`);
  }

  // Inject memory
  const mem = memoryContext(name);
  if (mem) {
    sections.push(`## 你的记忆\n${mem}`);
  }

  const systemPrompt = sections.join('\n\n---\n\n') + '\n';
  return { name, systemPrompt };
}
