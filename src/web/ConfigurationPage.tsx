import { useEffect, useState, type FormEvent } from 'react';
import { agentSchema, updateSettingsRequestSchema, type ModelTier, type NotificationSettings, type Settings, type SystemStatus, type TargetRepo, type Ticket, type UpdateSettingsRequest } from '../shared/api.ts';
import { api } from './live.ts';
import { AGENT_NAMES, STATE_LABELS, STATE_STYLES, tierLabel } from './tickets.ts';

const panel = 'rounded-xl border border-line bg-panel p-4';
const input = 'rounded-md border border-line2 bg-bg px-2.5 py-1.5';
const button = 'rounded-md border border-line2 px-2.5 py-1.5 hover:bg-white/10 disabled:opacity-40';
const tierKey = ({ agent, model, effort }: ModelTier) => JSON.stringify([agent, model, effort]);

export function ConfigurationPage({ page, tickets }: { page: 'agents' | 'settings'; tickets: Ticket[] }) {
  const [saved, setSaved] = useState<Settings>();
  const [repos, setRepos] = useState<TargetRepo[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    const repoRequest = page === 'settings' ? api.listTargetRepos() : Promise.resolve([]);
    void Promise.all([api.getSettings(), repoRequest]).then(([settings, targetRepos]) => {
      if (!current) return;
      setSaved(settings);
      setRepos(targetRepos);
      setFeedback(undefined);
    }).catch(() => {
      if (current) setFeedback({ text: 'Could not load settings.', error: true });
    });
    return () => { current = false; };
  }, [page, attempt]);

  async function save(change: UpdateSettingsRequest) {
    const validated = updateSettingsRequestSchema.safeParse(change);
    if (!validated.success) {
      setFeedback({ text: validated.error.issues[0]?.message ?? 'Check the settings values.', error: true });
      return;
    }
    setBusy(true);
    setFeedback(undefined);
    try {
      setSaved(await api.updateSettings(validated.data));
      setFeedback({ text: 'Settings saved.' });
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : 'Could not save settings.', error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto grid max-w-4xl gap-5">
      {page === 'settings' && <SystemHealth />}
      {saved ? (
        <SettingsEditor saved={saved} repos={repos} page={page} tickets={tickets} busy={busy} save={save} />
      ) : feedback ? (
        <button className={`${button} justify-self-start`} onClick={() => { setFeedback(undefined); setAttempt(attempt + 1); }}>Retry</button>
      ) : <p role="status">Loading settings…</p>}
      {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-red-300' : 'text-green-300'}>{feedback.text}</p>}
    </div>
  );
}

function SettingsEditor({ saved, repos, page, tickets, busy, save }: {
  saved: Settings;
  repos: TargetRepo[];
  page: 'agents' | 'settings';
  tickets: Ticket[];
  busy: boolean;
  save: (change: UpdateSettingsRequest) => Promise<void>;
}) {
  const [change, setChange] = useState<UpdateSettingsRequest>({});
  // The response becomes the baseline only after a successful save.
  const [baseline, setBaseline] = useState(saved);
  if (baseline !== saved) {
    setBaseline(saved);
    setChange({});
  }
  const edit = (patch: UpdateSettingsRequest) => setChange((current) => ({ ...current, ...patch }));
  const ladder = change.ladder ?? saved.ladder;
  function submit(event: FormEvent) {
    event.preventDefault();
    void save(change);
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="grid min-w-0 gap-5">
        {page === 'settings' && <GeneralSettings saved={saved} change={change} edit={edit} repos={repos} />}
        <Ladder ladder={ladder} tickets={page === 'agents' ? tickets : []} showTickets={page === 'agents'} onEdit={(ladder) => edit({ ladder })} />
        <button className={`${button} justify-self-start bg-blue-700 font-semibold hover:bg-blue-600`} disabled={Object.keys(change).length === 0}>
          {busy ? 'Saving…' : 'Save settings'}
        </button>
      </fieldset>
    </form>
  );
}

function Ladder({ ladder, tickets, showTickets, onEdit }: {
  ladder: Settings['ladder'];
  tickets: Ticket[];
  showTickets: boolean;
  onEdit: (ladder: Settings['ladder']) => void;
}) {
  const [dragged, setDragged] = useState<string | null>(null);
  const rows = ladder.toReversed();
  const active = tickets.filter(({ state }) => state !== 'merged' && state !== 'taken-over' && state !== 'cancelled');
  const rungTickets = (tier: ModelTier) => active.filter((ticket) =>
    tierKey(ticket.tier) === tierKey(tier) || (ticket.reviewTier && tierKey(ticket.reviewTier) === tierKey(tier)),
  );
  const move = (from: number, to: number) => {
    if (from < 0 || to < 0 || to >= rows.length || from === to) return;
    const ordered = [...rows];
    ordered.splice(to, 0, ordered.splice(from, 1)[0]!);
    onEdit(ordered.reverse());
  };
  return (
    <section className="grid gap-3">
      <div>
        <h2 className="text-lg font-bold">Ladder</h2>
        <p className="text-mute">Most capable at the top. Drag tiers or use the arrow buttons to reorder.</p>
      </div>
      <ol className="grid gap-2">
        {rows.map((tier, index) => {
          const key = tierKey(tier);
          const assigned = rungTickets(tier);
          return (
            <li key={key} className={`${panel} grid gap-3`}
              onDragOver={(event) => { if (dragged) event.preventDefault(); }}
              onDrop={(event) => {
                if (!dragged) return;
                event.preventDefault();
                move(rows.findIndex((row) => tierKey(row) === dragged), index);
                setDragged(null);
              }}
            >
              <div className="flex items-center gap-3">
                <span aria-hidden="true" title="Drag to reorder" className="cursor-grab text-mute" draggable
                  onDragStart={(event) => { event.dataTransfer.setData('text/plain', key); setDragged(key); }}
                  onDragEnd={() => setDragged(null)}>⠿</span>
                <h3 className="flex-1 font-semibold">{tierLabel(tier)}</h3>
                <button type="button" className={button} disabled={index === 0} aria-label={`Move ${tierLabel(tier)} up`} onClick={() => move(index, index - 1)}>↑</button>
                <button type="button" className={button} disabled={index === rows.length - 1} aria-label={`Move ${tierLabel(tier)} down`} onClick={() => move(index, index + 1)}>↓</button>
              </div>
              {showTickets && (assigned.length > 0 ? (
                <ul className="flex flex-wrap gap-2">
                  {assigned.map((ticket) => (
                    <li key={ticket.id}>
                      <a href={`#/tickets/${ticket.id}`} title={ticket.repo} className={`block rounded-md px-2 py-1 text-xs hover:underline ${STATE_STYLES[ticket.state]}`}>
                        {ticket.reviewTier && tierKey(ticket.reviewTier) === key ? 'Reviewing' : STATE_LABELS[ticket.state]} · #{ticket.issueNumber} {ticket.title}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-xs text-mute">No Tickets at this tier</p>)}
              <label className="grid gap-1 text-xs text-mute">
                Tier note <span className="sr-only">for {tierLabel(tier)}</span>
                <textarea className={`${input} resize-y text-sm text-zinc-100`} rows={2} value={tier.note ?? ''} onChange={(event) =>
                  onEdit(ladder.map((entry) => tierKey(entry) === key ? { ...entry, note: event.target.value } : entry))} />
              </label>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

const notificationLabels: Record<keyof NotificationSettings, string> = {
  plannerQuestion: 'Planner question',
  planDraft: 'Plan draft ready',
  mergeCheckpoint: 'Merge Checkpoint',
  handback: 'Handback',
  allPaused: 'All work paused',
  systemTrouble: 'System trouble',
};

function GeneralSettings({ saved, change, edit, repos }: {
  saved: Settings;
  change: UpdateSettingsRequest;
  edit: (patch: UpdateSettingsRequest) => void;
  repos: TargetRepo[];
}) {
  const planner = change.plannerTier ?? saved.plannerTier;
  return (
    <>
      <section className={`${panel} grid gap-3`}>
        <h2 className="text-lg font-bold">Planner Model Tier</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid min-w-0 gap-1">Agent
            <select className={input} value={planner.agent} onChange={(event) => edit({ plannerTier: { ...planner, agent: agentSchema.parse(event.target.value) } })}>
              {agentSchema.options.map((agent) => <option key={agent} value={agent}>{AGENT_NAMES[agent]}</option>)}
            </select>
          </label>
          {(['model', 'effort'] as const).map((field) => (
            <label className="grid min-w-0 gap-1 capitalize" key={field}>{field}
              <input required className={input} value={planner[field]} onChange={(event) => edit({ plannerTier: { ...planner, [field]: event.target.value } })} />
            </label>
          ))}
        </div>
      </section>
      <section className={`${panel} grid gap-3`}>
        <h2 className="text-lg font-bold">Run limits and retention</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {agentSchema.options.map((agent) => <NumberSetting key={agent} label={`${AGENT_NAMES[agent]} parallel limit`}
            value={change.parallelLimits?.[agent] ?? saved.parallelLimits[agent]}
            onEdit={(value) => edit({ parallelLimits: { ...change.parallelLimits, [agent]: value } })} />)}
          <NumberSetting label="Run time limit (minutes)" value={change.runTimeLimitMinutes ?? saved.runTimeLimitMinutes}
            onEdit={(runTimeLimitMinutes) => edit({ runTimeLimitMinutes })} />
          <NumberSetting label="CI wait limit (minutes)" value={change.ciWaitMinutes ?? saved.ciWaitMinutes}
            onEdit={(ciWaitMinutes) => edit({ ciWaitMinutes })} />
          <NumberSetting label="Log retention (days)" value={change.logRetentionDays ?? saved.logRetentionDays}
            onEdit={(logRetentionDays) => edit({ logRetentionDays })} />
        </div>
        <p className="text-xs text-mute">Log retention takes effect when scheduled housekeeping is available.</p>
      </section>
      <section className={`${panel} grid gap-3`}>
        <h2 className="text-lg font-bold">Notifications</h2>
        <div className="grid gap-2 sm:grid-cols-2">
          {(Object.keys(notificationLabels) as (keyof NotificationSettings)[]).map((type) => (
            <label className="flex gap-2" key={type}>
              <input type="checkbox" checked={change.notifications?.[type] ?? saved.notifications[type]}
                onChange={(event) => edit({ notifications: { ...change.notifications, [type]: event.target.checked } })} />
              {notificationLabels[type]}
            </label>
          ))}
        </div>
        <p className="text-xs text-mute">A switched-off type still counts in Needs you; it just sends no OS notification.</p>
      </section>
      <section className={`${panel} grid gap-3`}>
        <h2 className="text-lg font-bold">Target Repos</h2>
        {repos.length === 0 && <p className="text-mute">No Target Repos configured.</p>}
        {repos.map(({ id, owner, name }) => {
          const settings = saved.repoSettings[id];
          if (!settings) return null;
          const edits = change.repoSettings?.[id];
          return (
            <fieldset key={id} className="flex flex-wrap gap-4 border-t border-line pt-2">
              <legend className="pr-2 font-semibold">{owner}/{name}</legend>
              {([['autoMerge', 'Auto-merge'], ['advisoryReview', 'Advisory Review for One-way Tickets']] as const).map(([key, label]) => (
                <label key={key} className="flex gap-2">
                  <input type="checkbox" checked={edits?.[key] ?? settings[key]} onChange={(event) => edit({
                    repoSettings: { ...change.repoSettings, [id]: { ...edits, [key]: event.target.checked } },
                  })} />
                  {label}
                </label>
              ))}
            </fieldset>
          );
        })}
      </section>
    </>
  );
}

function NumberSetting({ label, value, onEdit }: { label: string; value: number; onEdit: (value: number) => void }) {
  return (
    <label className="grid gap-1">{label}
      <input className={input} type="number" required min={1} step={1} value={Number.isNaN(value) ? '' : value}
        onChange={(event) => onEdit(event.target.valueAsNumber)} />
    </label>
  );
}

function SystemHealth() {
  const [health, setHealth] = useState<SystemStatus>();
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const status = await api.getSystem();
        if (active) { setHealth(status); setUnavailable(false); }
      } catch {
        if (active) setUnavailable(true);
      } finally {
        if (active) timer = setTimeout(() => void refresh(), 10_000);
      }
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, []);

  return (
    <section className={panel}>
      <h2 className="text-lg font-bold">System health</h2>
      {unavailable ? <p role="status" className="mt-2 text-amber-300">System health unavailable.</p> : health ? (
        <dl className="mt-3 grid gap-3 sm:grid-cols-2">
          {health.agents.map(({ agent, connected }) => (
            <div key={agent}>
              <dt className="text-mute">{AGENT_NAMES[agent]}</dt>
              <dd>{connected ? 'Connected' : 'Disconnected'} · {health.slotsInUse[agent]} slots in use</dd>
            </div>
          ))}
          <div><dt className="text-mute">GitHub</dt><dd>{{ 'not-polled': 'Waiting for first poll', reachable: 'Reachable', 'poll-failed': 'Poll failed' }[health.github]}</dd></div>
          <div><dt className="text-mute">Last GitHub poll</dt><dd>{health.lastPollAt ? new Date(health.lastPollAt).toLocaleString() : 'Never'}</dd></div>
          <div><dt className="text-mute">Data folder size</dt><dd>{health.dataFolderBytes == null ? 'Unavailable' : `${health.dataFolderBytes.toLocaleString()} bytes`}</dd></div>
        </dl>
      ) : <p role="status" className="mt-2 text-mute">Loading system health…</p>}
    </section>
  );
}
