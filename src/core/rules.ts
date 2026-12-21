export type PackId = 'general' | 'coding' | 'research' | 'writing';

const BASE = [
  'Give each deliverable once. After it, end with a one-line receipt: Version | Changed items | Verification | Unresolved.',
  'Never repeat a deliverable you already gave; refer to it instead.',
  'If a task cannot be verified as asked, ask for the missing input first.',
  'If the same step fails twice, stop and report the last observed state.',
  'Never wait in a loop for approvals or background jobs; stop and say what to resume with.',
];

const PACKS: Record<PackId, string[]> = {
  general: ['Answer directly, then add only what the person needs to act.'],
  coding: [
    'Change only what was asked; return changed code once, as a complete file or a minimal diff.',
    'Say how the change was checked.',
  ],
  research: ['Lead with the finding. Cite sources inline. Mark anything unverified as such.'],
  writing: ['Return the full draft once. For later edits, return only the changed passages.'],
};

export const PACK_LABELS: Record<PackId, string> = {
  general: 'General',
  coding: 'Coding',
  research: 'Research',
  writing: 'Writing',
};

/** The system prompt is stable across a thread, so providers can cache it. */
export function systemPrompt(pack: PackId, custom: string[] = []): string {
  return [...BASE, ...PACKS[pack], ...custom].map(r => `- ${r}`).join('\n');
}

// ---------- Workflow skills (0.4.0) ----------

export type SkillId = 'interview';

/**
 * Interview me: clarify before building, so a run that misses the brief isn't paid for twice.
 * Added after the pack rules, so the stable pack prefix still caches.
 */
const SKILLS: Record<SkillId, string[]> = {
  interview: [
    'Interview mode: before doing the task, ask the questions needed to make the request clear.',
    'Ask at most 3 short questions per turn, most important first; offer likely answers where you can.',
    'Do not start the work or write a draft while questions remain.',
    'When the request is clear, or the person says to go ahead, write a short spec titled "Spec": goal, inputs, constraints, decisions, what done looks like, and open risks. Then stop.',
  ],
};

export const SKILL_LABELS: Record<SkillId, string> = { interview: 'Interview me' };
export const isSkill = (x: unknown): x is SkillId => x === 'interview';

export function skillRules(skill: SkillId | null | undefined): string[] {
  return skill ? SKILLS[skill] : [];
}

/**
 * Start over with what we learned: a fresh thread that carries the goal, the
 * decisions and the lessons, and none of the history. For a thread that went off
 * course, so the next attempt stops paying to re-send it.
 */
export const LESSONS_INSTRUCTION =
  'This thread is being restarted. Write a Fresh-Start Brief for a new thread, under 200 words: ' +
  'the goal, confirmed facts and decisions, what was tried that did not work and why, ' +
  'what to do differently, and the exact next step. Plain sentences, no preamble, no apology.';

// ---------- Short answers (0.6.0) ----------

/**
 * Output is the most expensive part of a reply. The rule sits in the system prompt for every
 * request, briefs included, so turning it on changes the cached prefix once, not every turn.
 */
export const SHORT_RULE = 'Answer briefly: lead with the answer and skip preamble, restating the question and closing offers. Use a few short paragraphs or a short list at most, unless the person asks for more detail.';
/** Output cap for chat replies while short answers is on (briefs and step plans keep their own limits). */
export const SHORT_MAX = 1024;
