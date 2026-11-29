// The Ladder: Model Tiers ordered least to most capable. Escalation climbs it.
import type { Agent, EscalationSettings, ModelTier } from '../shared/api.ts';

export const DEFAULT_LADDER: ModelTier[] = [
  { agent: 'claude', model: 'haiku', effort: 'medium' },
  { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' },
  { agent: 'claude', model: 'sonnet', effort: 'medium' },
  { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
  { agent: 'claude', model: 'opus', effort: 'high' },
  { agent: 'codex', model: 'gpt-6.2-astra', effort: 'high' },
];

export const DEFAULT_ESCALATION_SETTINGS: EscalationSettings = {
  ladder: DEFAULT_LADDER,
  runTimeLimitMinutes: 60,
  ciWaitMinutes: 60,
};

export function tierLabel(tier: ModelTier): string {
  return `${tier.agent}:${tier.model}/${tier.effort}`;
}

// The first Model Tier of `agent` above `tier` on the Ladder, or undefined when
// there is none (or `tier` is not on the Ladder). Routing moves a Ticket off an
// Agent near its quota limit this way.
export function nextTierOf(ladder: ModelTier[], tier: ModelTier, agent: ModelTier['agent']): ModelTier | undefined {
  const at = ladder.findIndex((t) => tierLabel(t) === tierLabel(tier));
  return at < 0 ? undefined : ladder.slice(at + 1).find((t) => t.agent === agent);
}

export const otherAgent = (agent: ModelTier['agent']): ModelTier['agent'] => (agent === 'claude' ? 'codex' : 'claude');

// The next more capable Model Tier a connected Agent can run, or undefined at the
// top. A tier that is not on the Ladder (it was edited away) has nowhere to climb to either.
export function nextTier(ladder: ModelTier[], tier: ModelTier, agents: readonly Agent[]): ModelTier | undefined {
  const at = ladder.findIndex((t) => tierLabel(t) === tierLabel(tier));
  return at < 0 ? undefined : ladder.slice(at + 1).find((t) => agents.includes(t.agent));
}

// The tier a Ticket can actually run on: its own when its Agent is connected, else
// the next connected tier above it, else the most capable connected tier (also when
// `tier` is not on the Ladder). Undefined only when no Agent is connected.
export function connectedTier(ladder: ModelTier[], tier: ModelTier, agents: readonly Agent[]): ModelTier | undefined {
  if (agents.includes(tier.agent)) return tier;
  return nextTier(ladder, tier, agents) ?? ladder.findLast((t) => agents.includes(t.agent));
}

// The other Agent's next tier above the author's, or its most capable one. With the
// other Agent not connected, the author's own Agent stands in the same way.
export function reviewerTier(ladder: ModelTier[], author: ModelTier, agents: readonly Agent[]): ModelTier | undefined {
  const other = otherAgent(author.agent);
  const agent = agents.includes(other) ? other : author.agent;
  return nextTierOf(ladder, author, agent) ?? ladder.findLast((tier) => tier.agent === agent);
}
