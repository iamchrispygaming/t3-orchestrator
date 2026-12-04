// Activity: what happened, grouped by day (the user's days), with filters.
import { useEffect, useState } from 'react';
import type { ActivityActor, ActivityEvent, ActivityFeed, ActivityFilter, Plan, Ticket } from '../shared/api.ts';
import { clockTime } from './HomePage.tsx';
import { api } from './live.ts';

const FILTERS: { id: ActivityFilter | null; label: string }[] = [
  { id: null, label: 'All' },
  { id: 'auto-merged', label: 'Auto-merged' },
  { id: 'handbacks', label: 'Handbacks' },
  { id: 'escalations', label: 'Escalations' },
  { id: 'reviews', label: 'Reviews' },
  { id: 'planner', label: 'Planner' },
  { id: 'you', label: 'You' },
];

const ACTORS: Record<ActivityActor, { label: string; style: string }> = {
  you: { label: 'You', style: 'bg-sky-500/15 text-sky-300' },
  planner: { label: 'Planner', style: 'bg-violet-400/15 text-violet-300' },
  orchestrator: { label: 'Orchestrator', style: 'bg-zinc-700/60 text-zinc-300' },
  claude: { label: 'Claude Code', style: 'bg-orange-400/15 text-orange-300' },
  codex: { label: 'Codex', style: 'bg-blue-500/15 text-blue-300' },
};

const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });

function dayLabel(day: string): string {
  const today = dayKey.format(new Date());
  const yesterday = dayKey.format(new Date(Date.now() - 86_400_000));
  if (day === today) return 'Today';
  if (day === yesterday) return 'Yesterday';
  // Noon UTC stays on the same date in every time zone.
  return new Date(`${day}T12:00:00Z`).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function linkOf(event: ActivityEvent): string | undefined {
  if (event.ticketId !== undefined) return `#/tickets/${event.ticketId}`;
  if (event.planId !== undefined) return `#/planner/${event.planId}`;
  return undefined;
}

function EventRow({ event }: { event: ActivityEvent }) {
  const actor = ACTORS[event.actor] ?? { label: event.actor, style: 'bg-white/5' };
  const href = linkOf(event);
  const body = (
    <>
      <span className={`w-24 flex-none rounded-md px-2 py-0.5 text-center text-xs font-semibold ${actor.style}`}>{actor.label}</span>
      <span className="min-w-0">
        <b className="font-semibold">{event.title}</b>
        <small className="block text-xs text-dim">{[event.repo, event.detail].filter(Boolean).join(' · ')}</small>
      </span>
      <span className="ml-auto pl-3 text-xs whitespace-nowrap text-dim">{clockTime(event.at)}</span>
    </>
  );
  const className = 'flex items-start gap-3 py-2.5 text-sm';
  return href ? <a href={href} className={`${className} hover:bg-white/5`}>{body}</a> : <div className={className}>{body}</div>;
}

export function ActivityPage({ tickets, plans }: { tickets: Ticket[]; plans: Plan[] }) {
  const [filter, setFilter] = useState<ActivityFilter | null>(null);
  const [feed, setFeed] = useState<ActivityFeed | null>(null);
  const [failed, setFailed] = useState(false);

  // Refetched when the filter changes and whenever a Ticket or Plan changes.
  useEffect(() => {
    const controller = new AbortController();
    api
      .getActivity({ timeZone, ...(filter ? { filter } : {}) }, controller.signal)
      .then((next) => {
        setFeed(next);
        setFailed(false);
      })
      .catch(() => controller.signal.aborted || setFailed(true));
    return () => controller.abort();
  }, [filter, tickets, plans]);

  return (
    <div className="max-w-4xl">
      <div className="mb-4 flex flex-wrap gap-2">
        {FILTERS.map(({ id, label }) => (
          <button
            key={label}
            type="button"
            aria-pressed={filter === id}
            onClick={() => setFilter(id)}
            className={`rounded-full border px-3 py-1 text-xs font-semibold ${
              filter === id ? 'border-blue-500 bg-blue-500/15 text-blue-300' : 'border-line2 text-zinc-300 hover:bg-white/5'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      {failed && <p role="alert" className="mb-3 text-sm text-amber-300">Could not load the Activity feed.</p>}
      {!feed ? (
        !failed && <p className="text-mute">Loading…</p>
      ) : feed.days.length === 0 ? (
        <p className="text-mute">Nothing on record{filter ? ' for this filter' : ''} yet.</p>
      ) : (
        <div className="rounded-xl border border-line bg-panel px-5 pb-2">
          {feed.days.map(({ day, events }) => (
            <section key={day}>
              <h3 className="mt-4 mb-1 text-xs font-semibold tracking-[.07em] text-mute uppercase">{dayLabel(day)}</h3>
              <div className="divide-y divide-line">
                {events.map((event, i) => <EventRow key={`${event.at}:${i}`} event={event} />)}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
