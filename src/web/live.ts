// Live dashboard state from GET /api/events (SSE). The browser's EventSource
// reconnects by itself, and every (re)connect starts with a fresh snapshot.
import { useEffect, useState } from 'react';
import { serverEventSchema, type NeedsYou, type Plan, type Ticket } from '../shared/api.ts';
import { createApiClient } from './api.ts';

export const api = createApiClient((path, init) => fetch(path, init));

// Output lines kept per Ticket for its card; the drawer fetches the full output.
const CARD_LINES = 20;

export type LiveState = {
  connected: boolean;
  tickets: Ticket[];
  plans: Plan[]; // drafts and approved Plans; a discarded one leaves the list
  output: ReadonlyMap<number, string[]>; // latest lines per Ticket id
  needsYou: NeedsYou; // the server's count, with what each item is and where to act on it
};

type OutputListener = (ticketId: number, text: string) => void;
const outputListeners = new Set<OutputListener>();

// Every live output line, as it arrives on the dashboard's one event stream.
export function onOutput(listener: OutputListener): () => void {
  outputListeners.add(listener);
  return () => outputListeners.delete(listener);
}

export function useLive(): LiveState {
  const [state, setState] = useState<LiveState>({
    connected: false, tickets: [], plans: [], output: new Map(), needsYou: { count: 0, items: [] },
  });

  useEffect(() => {
    const source = new EventSource('/api/events');
    const append = (ticketId: number, lines: string[]) =>
      setState((s) => {
        const output = new Map(s.output);
        output.set(ticketId, [...(output.get(ticketId) ?? []), ...lines].slice(-CARD_LINES));
        return { ...s, output };
      });

    const onEvent = (message: MessageEvent<string>) => {
      const event = serverEventSchema.parse(JSON.parse(message.data));
      if (event.type === 'snapshot') {
        setState({ connected: true, tickets: event.tickets, plans: event.plans, output: new Map(), needsYou: event.needsYou });
        // Cards of Tickets already working show their latest lines straight away.
        for (const ticket of event.tickets.filter((t) => t.state === 'running' || t.state === 'reviewing')) {
          void api.getTicket(ticket.id).then((detail) => append(ticket.id, detail.output.slice(-CARD_LINES)));
        }
      } else if (event.type === 'ticket') {
        setState((s) => {
          const known = s.tickets.some((t) => t.id === event.ticket.id);
          const tickets = known
            ? s.tickets.map((t) => (t.id === event.ticket.id ? event.ticket : t))
            : [...s.tickets, event.ticket];
          return { ...s, tickets };
        });
      } else if (event.type === 'plan') {
        setState((s) => {
          const known = s.plans.some((p) => p.id === event.plan.id);
          const plans = known ? s.plans.map((p) => (p.id === event.plan.id ? event.plan : p)) : [...s.plans, event.plan];
          return { ...s, plans };
        });
      } else if (event.type === 'plan-discarded') {
        setState((s) => ({ ...s, plans: s.plans.filter((p) => p.id !== event.planId) }));
      } else if (event.type === 'needs-you') {
        setState((s) => ({ ...s, needsYou: event.needsYou }));
      } else if (event.type === 'output') {
        append(event.ticketId, [event.text]);
        for (const listener of outputListeners) listener(event.ticketId, event.text);
      }
    };

    for (const type of ['snapshot', 'ticket', 'plan', 'plan-discarded', 'output', 'needs-you']) source.addEventListener(type, onEvent);
    source.onerror = () => setState((s) => ({ ...s, connected: false }));
    return () => source.close();
  }, []);

  return state;
}
