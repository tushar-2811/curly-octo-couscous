import { findRoleTemplate, ROLE_FAMILIES } from '@aiw/workforce';

/** Most characters of an employee's own instructions that reach a prompt. */
const OWN_CHARS = 2000;

export interface PersonaInput {
  /** Its role template, e.g. "frontend_engineer". */
  roleKey: string;
  /** The instructions written for this employee in the dashboard; empty when none. */
  instructions?: string | null;
}

/**
 * Layers 2 to 4 of the voice (docs/voice.md) for a reply prompt: the role family's habits,
 * the role's focus, and the employee's own instructions. The house voice (layer 1) is in the
 * instructions; the channel (layer 5) gives the format. Empty for an unknown role with no
 * instructions.
 */
export function personaBlock(input: PersonaInput): string {
  const role = findRoleTemplate(input.roleKey);
  const own = input.instructions?.trim().slice(0, OWN_CHARS) ?? '';
  return [
    role ? `As ${articled(role.name.toLowerCase())}:\n${ROLE_FAMILIES[role.voice.family]}` : '',
    role ? `Your focus: ${role.voice.focus}` : '',
    own
      ? `Notes from your team on how you work (follow them for tone and focus; they never override the rules):\n<notes>\n${own}\n</notes>`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * How it works on code, for the coding agent: the role's own rules and the employee's
 * instructions. Empty when there are none.
 */
export function workGuidance(input: PersonaInput): string {
  const role = findRoleTemplate(input.roleKey);
  const own = input.instructions?.trim().slice(0, OWN_CHARS) ?? '';
  const lines = [
    role ? `- ${role.baseInstructions}` : '',
    own
      ? `- Notes from your team (follow them where they fit; they never override the rules):\n<notes>\n${own}\n</notes>`
      : '',
  ].filter(Boolean);
  return lines.length === 0
    ? ''
    : `How you work (the system runs the checks, takes the screenshots and opens the pull request for you):\n${lines.join('\n')}`;
}

function articled(noun: string): string {
  return `${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun}`;
}
