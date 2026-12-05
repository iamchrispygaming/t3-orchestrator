// Home: "Since you last looked". A one-line headline, then Your turn (each with
// its action), Done without you (auto-merged) and Still going. The browser
// remembers when the user last looked; the server derives the rest.
import { useEffect, useState, type ReactNode } from 'react';
import type { Home, Plan, Ticket, YourTurnItem } from '../shared/api.ts';
import { AgentIcon } from './icons.tsx';
import { api } from './live.ts';
import { STATE_LABELS, STATE_STYLES, tierLabel } from './tickets.ts';

const LAST_LOOKED_KEY = 't3o.homeLastLooked';

function readLastLooked(): string | undefined {
  try {
    const value = localStorage.getItem(LAST_LOOKED_KEY);
    return value && !Number.isNaN(Date.parse(value)) ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeLastLooked(at: string): void {
  try {
    localStorage.setItem(LAST_LOOKED_KEY, at);
  } catch {
    // Private windows may refuse storage; the next visit then counts everything as new.
  }
}

export function timeAgo(iso: string, now = Date.now()): string {
  const minutes = Math.round((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// The time the user last looked, read once per visit to Home (the initializer
// only reads, so a double render reads the same value), and when this visit began.
function useSince(): { since: string | undefined; visitedAt: string } {
  const [since] = useState(readLastLooked);
  const [visitedAt] = useState(() => new Date().toISOString());
  return { since, visitedAt };
}

function ActionLink({ item }: { item: YourTurnItem }) {
  const { label, target } = item.action;
  const className = 'ml-auto flex-none rounded-md border border-line2 px-2.5 py-1 text-xs font-semibold hover:bg-white/10';
  if (target.type === 'pull-request') {
    return <a className={className} href={target.url} target="_blank" rel="noreferrer">{label}</a>;
  }
  const href = target.type === 'ticket' ? `#/tickets/${target.ticketId}` : `#/planner/${target.planId}`;
  return <a className={className} href={href}>{label}</a>;
}

const KIND_STYLES: Record<string, string> = {
  handback: 'text-red-300',
  'awaiting-merge': 'text-blue-300',
};

function Group({ title, children, empty }: { title: string; children: ReactNode[]; empty: string }) {
  return (
    <section className="mb-7">
      <h3 className="mb-2 text-xs font-semibold tracking-[.07em] text-mute uppercase">{title}</h3>
      {children.length > 0 ? <div className="divide-y divide-line">{children}</div> : <p className="py-2 text-sm text-dim">{empty}</p>}
    </section>
  );
}

export function HomePage({ tickets, plans }: { tickets: Ticket[]; plans: Plan[] }) {
  const { since, visitedAt } = useSince();
  const [home, setHome] = useState<Home | null>(null);
  const [failed, setFailed] = useState(false);

  // This visit becomes the next "last looked" only once its summary has been shown;
  // a visit whose load failed leaves the earlier cutoff in place.
  const shown = home !== null;
  useEffect(() => {
    if (shown) writeLastLooked(visitedAt);
  }, [shown, visitedAt]);

  // Refetched whenever a Ticket or Plan changes, with the same "last looked".
  useEffect(() => {
    const controller = new AbortController();
    api
      .getHome(since ? { since } : {}, controller.signal)
      .then((next) => {
        setHome(next);
        setFailed(false);
      })
      .catch(() => controller.signal.aborted || setFailed(true));
    return () => controller.abort();
  }, [since, tickets, plans]);

  if (!home) {
    return <div className="grid h-full place-items-center text-mute">{failed ? 'Could not load Home.' : 'Loading…'}</div>;
  }

  return (
    <div className="max-w-3xl">
      <div className="text-sm text-mute">{home.since ? `Since you last looked · ${timeAgo(home.since)}` : 'Your first look'}</div>
      <p className="mt-1.5 mb-6 text-2xl leading-snug font-bold tracking-tight">{home.headline}</p>
      {failed && <p role="alert" className="mb-4 text-sm text-amber-300">Could not refresh; showing the last summary.</p>}

      <Group title={`Your turn · ${home.yourTurn.length}`} empty="Nothing waits on you.">
        {home.yourTurn.map((item) => (
          <div key={`${item.kind}:${JSON.stringify(item.action.target)}`} className="flex items-center gap-3 py-2.5 text-sm">
            {item.new && <i className="size-1.5 flex-none rounded-full bg-blue-400" title="New since you last looked" />}
            <span className="min-w-0">
              <span className={`font-semibold ${KIND_STYLES[item.kind] ?? 'text-violet-300'}`}>{item.title}</span>{' '}
              <span className="text-mute">· {item.detail}</span>
              <span className="block text-xs text-dim">{item.repo}{item.at ? ` · ${timeAgo(item.at)}` : ''}</span>
            </span>
            <ActionLink item={item} />
          </div>
        ))}
      </Group>

      <Group title="Done without you" empty="Nothing auto-merged since you last looked.">
        {home.doneWithoutYou.map((event) => (
          <a key={`${event.ticketId}:${event.at}`} href={`#/tickets/${event.ticketId}`} className="flex items-center gap-3 py-2.5 text-sm hover:bg-white/5">
            <span>
              <b className="font-semibold">{event.title}</b> <span className="text-mute">· {event.detail}</span>
            </span>
            <span className="ml-auto text-xs text-dim">{clockTime(event.at)}</span>
          </a>
        ))}
      </Group>

      <Group title="Still going" empty="Nothing is running or queued.">
        {[
          ...home.stillGoing.tickets.map((t) => (
            <a key={`t${t.ticketId}`} href={`#/tickets/${t.ticketId}`} className="flex items-center gap-3 py-2 text-sm hover:bg-white/5">
              <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${STATE_STYLES[t.state] ?? 'bg-white/5'}`}>
                {STATE_LABELS[t.state] ?? t.state}
              </span>
              <span className="min-w-0 truncate">#{t.issueNumber} {t.title}</span>
              <span className="ml-auto flex items-center gap-2 text-xs text-dim">
                {tierLabel(t.tier)}
                <span className="scale-75"><AgentIcon agent={t.tier.agent} /></span>
              </span>
            </a>
          )),
          ...home.stillGoing.plans.map((p) => (
            <a key={`p${p.planId}`} href={`#/planner/${p.planId}`} className="flex items-center gap-3 py-2 text-sm hover:bg-white/5">
              <span className="rounded-full bg-violet-400/10 px-2.5 py-0.5 text-xs font-semibold text-violet-300">Planning</span>
              <span className="min-w-0 truncate">{p.title}</span>
              <span className="ml-auto text-xs text-dim">{p.repo}</span>
            </a>
          )),
        ]}
      </Group>
    </div>
  );
}
