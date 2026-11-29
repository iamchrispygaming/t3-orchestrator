import { readFileSync } from 'node:fs';

export const prSkill = readFileSync(new URL('./skills/pr/SKILL.md', import.meta.url), 'utf8');

// The first paragraph of the credited skill's Merge Danger section defines doors
// for both the Planner and the Agents. The rest describes writing a PR body.
const definition = /^### Merge Danger\r?\n\r?\n([^\r\n]+)/m.exec(prSkill)?.[1];
if (!definition) throw new Error('The PR skill is missing its Merge Danger definition');
export const doorDefinition = definition;
