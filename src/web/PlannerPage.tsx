// The Planner page: the chat with the Planner on the left, the live Plan draft on
// the right with Approve, Discard and the direct edits (Model Tier, door, small
// text). "New idea" opens a fresh Plan for a chosen Target Repo; every open Plan
// has a tab. Everything updates from the dashboard's event stream.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Door, EditPlanDraftRequest, ModelTier, Plan, PlanDiff, PlanMessage, PlanRound, PlanStatus, StartPlanRequest, TargetRepo } from '../shared/api.ts';
import { Icon } from './icons.tsx';
import { api } from './live.ts';
import { tierLabel } from './tickets.ts';

// A Plan id, the New idea form, or nothing chosen (the first open Plan).
export type PlannerRoute = number | 'new' | null;

const button = 'rounded-md border border-line2 px-2.5 py-1.5 text-sm hover:bg-white/10 disabled:opacity-40 disabled:hover:bg-transparent';
const field = 'rounded-md border border-line2 bg-bg px-2.5 py-1.5 disabled:opacity-60';
const tierKey = ({ agent, model, effort }: ModelTier) => JSON.stringify([agent, model, effort]);

const STATUS: Record<PlanStatus, { label: string; style: string }> = {
  thinking: { label: 'Planner thinking', style: 'text-blue-400 bg-blue-500/10' },
  asking: { label: 'Waiting on you', style: 'text-amber-300 bg-amber-400/10' },
  drafted: { label: 'Draft ready', style: 'text-green-400 bg-green-500/10' },
  failed: { label: 'Planner stopped', style: 'text-red-300 bg-red-400/10' },
  publishing: { label: 'Publishing', style: 'text-blue-400 bg-blue-500/10' },
  approved: { label: 'Approved', style: 'text-violet-300 bg-violet-400/10' },
  paused: { label: 'Paused for quota', style: 'text-orange-300 bg-orange-400/10' },
  cancelled: { label: 'Cancelled', style: 'text-zinc-400 bg-white/5' },
};

// The draft can be edited directly whenever the Planner is not mid-turn and approval hasn't started.
const editable = (plan: Plan) =>
  plan.draft !== null && (plan.status === 'asking' || plan.status === 'drafted' || plan.status === 'failed' || plan.status === 'paused');
const isOpen = (plan: Plan) => plan.status !== 'approved' && plan.status !== 'cancelled';

function planTitle(plan: Plan): string {
  if (plan.draft) return plan.draft.spec.title;
  if (plan.seedIssueNumber !== undefined) return `Issue #${plan.seedIssueNumber}`;
  const idea = plan.messages.find((m) => m.from === 'user')?.text ?? `Plan ${plan.id}`;
  return idea.length > 48 ? `${idea.slice(0, 47)}…` : idea;
}

function PlanStatusPill({ status }: { status: PlanStatus }) {
  const { label, style } = STATUS[status];
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ${style}`}>
      <i className={`size-1.5 rounded-full bg-current ${status === 'thinking' || status === 'publishing' ? 'blink' : ''}`} />
      {label}
    </span>
  );
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const body = message.match(/: (\{.*\})$/)?.[1];
  try {
    const parsed: unknown = body && JSON.parse(body);
    if (parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string') return parsed.error;
  } catch {
    // not an API error body: show the message as it is
  }
  return message;
}

// Runs one API call at a time and keeps its error for display.
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run<T>(call: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    setError(undefined);
    try {
      return await call();
    } catch (e) {
      setError(errorText(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

export function PlannerPage({ plans, loaded, route, go }: {
  plans: Plan[];
  loaded: boolean; // the event stream's snapshot has arrived
  route: PlannerRoute;
  go: (hash: string) => void;
}) {
  const [repos, setRepos] = useState<TargetRepo[]>();
  const [ladder, setLadder] = useState<ModelTier[]>([]);
  // A Plan just started shows at once, before its first event arrives.
  const [started, setStarted] = useState<Plan>();

  useEffect(() => {
    void api.listTargetRepos().then(setRepos).catch(() => setRepos([]));
    void api.getSettings().then((s) => setLadder(s.ladder)).catch(() => setLadder([]));
  }, []);

  const openPlans = plans.filter(isOpen);
  const chosen =
    route === 'new'
      ? undefined
      : route === null
        ? openPlans[0]
        : (plans.find((p) => p.id === route) ?? (started?.id === route ? started : undefined));
  const showForm = route === 'new' || (route === null && !chosen && loaded);
  const tabs = chosen && !isOpen(chosen) ? [...openPlans, chosen] : openPlans;
  const repoName = (id: number) => {
    const repo = repos?.find((r) => r.id === id);
    return repo ? `${repo.owner}/${repo.name}` : `Target Repo ${id}`;
  };

  return (
    <div className="grid h-full grid-rows-[auto_1fr]">
      <div className="flex items-center gap-1 overflow-x-auto border-b border-line px-4 py-2" role="tablist" aria-label="Open Plans">
        {tabs.map((plan) => (
          <a
            key={plan.id}
            role="tab"
            aria-selected={plan.id === chosen?.id}
            href={`#/planner/${plan.id}`}
            className={`flex max-w-72 items-center gap-2 rounded-lg px-3 py-1.5 text-sm ${
              plan.id === chosen?.id ? 'bg-white/10 font-semibold' : 'text-zinc-400 hover:bg-white/5'
            }`}
            title={`${planTitle(plan)} · ${repoName(plan.repoId)}`}
          >
            <i className={`size-1.5 flex-none rounded-full ${STATUS[plan.status].style.split(' ')[0]} bg-current`} />
            <span className="truncate">{planTitle(plan)}</span>
          </a>
        ))}
        <a
          role="tab"
          aria-selected={showForm}
          href="#/planner/new"
          className={`rounded-lg px-3 py-1.5 text-sm ${showForm ? 'bg-white/10 font-semibold' : 'text-zinc-400 hover:bg-white/5'}`}
        >
          + New idea
        </a>
      </div>

      {showForm ? (
        <NewIdea
          repos={repos}
          onStarted={(plan) => {
            setStarted(plan);
            go(`#/planner/${plan.id}`);
          }}
        />
      ) : chosen ? (
        <div className="grid min-h-0 grid-cols-2">
          <Chat key={chosen.id} plan={chosen} repo={repoName(chosen.repoId)} />
          <Draft key={chosen.id} plan={chosen} repo={repoName(chosen.repoId)} ladder={ladder} onDiscarded={() => go('#/planner')} />
        </div>
      ) : !loaded ? (
        <p className="p-8 text-mute" role="status">Loading Plans…</p>
      ) : (
        <div className="grid place-items-center text-mute">
          <p>
            Plan {route} is not open: it was discarded. <a className="text-blue-400 underline" href="#/planner">Back to the Planner</a>
          </p>
        </div>
      )}
    </div>
  );
}

function NewIdea({ repos, onStarted }: { repos: TargetRepo[] | undefined; onStarted: (plan: Plan) => void }) {
  const [repoId, setRepoId] = useState<number>();
  const [idea, setIdea] = useState('');
  const [issue, setIssue] = useState('');
  const action = useAction();
  const chosenRepo = repoId ?? repos?.[0]?.id;
  const issueNumber = /^#?[1-9][0-9]*$/.test(issue.trim()) ? Number(issue.trim().replace('#', '')) : undefined;
  const issueInvalid = issue.trim() !== '' && issueNumber === undefined;
  const ready = !issueInvalid && (issueNumber !== undefined || idea.trim() !== '');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (chosenRepo === undefined || !ready) return;
    // From an issue the idea is optional: the issue is the source material.
    const req: StartPlanRequest =
      issueNumber !== undefined
        ? { repoId: chosenRepo, seedIssueNumber: issueNumber, ...(idea.trim() ? { idea: idea.trim() } : {}) }
        : { repoId: chosenRepo, idea: idea.trim() };
    const plan = await action.run(() => api.startPlan(req));
    if (plan) {
      setIdea('');
      setIssue('');
      onStarted(plan);
    }
  }

  if (!repos) return <p className="p-8 text-mute" role="status">Loading Target Repos…</p>;
  if (repos.length === 0) {
    return (
      <p className="p-8 text-mute">
        Add a Target Repo in <a className="text-blue-400 underline" href="#/settings">Settings</a> first: the Planner plans against one.
      </p>
    );
  }
  return (
    <form onSubmit={submit} className="mx-auto mt-10 grid w-full max-w-2xl content-start gap-4 px-6">
      <h2 className="text-lg font-bold">New idea</h2>
      <p className="text-sm text-mute">
        The Planner reads the Target Repo first, then interviews you in rounds and drafts a Plan beside the chat. Nothing reaches GitHub until you approve it.
      </p>
      <label className="grid gap-1.5 text-sm">
        Target Repo
        <select className={field} value={chosenRepo} onChange={(e) => setRepoId(Number(e.target.value))}>
          {repos.map((repo) => (
            <option key={repo.id} value={repo.id}>
              {repo.owner}/{repo.name}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1.5 text-sm">
        From an existing issue (optional)
        <input
          className={`${field} w-40`}
          value={issue}
          onChange={(e) => setIssue(e.target.value)}
          placeholder="#123"
          aria-invalid={issueInvalid}
        />
        {issueInvalid && <span className="text-xs text-red-300">An issue number, such as 123 or #123.</span>}
      </label>
      <label className="grid gap-1.5 text-sm">
        {issueNumber !== undefined ? 'Anything to add to the issue (optional)' : 'The idea'}
        <textarea
          className={`${field} min-h-40`}
          value={idea}
          onChange={(e) => setIdea(e.target.value)}
          placeholder={issueNumber !== undefined ? 'The Planner reads the issue; add what it should know beyond it.' : 'What should be built or changed?'}
          autoFocus
        />
      </label>
      <div className="flex items-center gap-3">
        <button className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-semibold hover:bg-blue-500 disabled:opacity-40" disabled={action.busy || !ready}>
          Start planning
        </button>
        {action.error && <span role="alert" className="text-sm text-red-300">{action.error}</span>}
      </div>
    </form>
  );
}

// The round still waiting for answers, if the Planner is asking.
function openRound(plan: Plan): PlanRound | null {
  if (plan.status !== 'asking') return null;
  const last = plan.messages.findLast((m) => m.from === 'planner');
  return last?.from === 'planner' ? last.round : null;
}

// What the user has typed but not sent, per Plan, so switching Plans (or pages)
// and coming back restores it. Answers belong to the round they were typed for.
type Unsent = { round: number | null; answers: string[]; text: string };
const unsentByPlan = new Map<number, Unsent>();

function useUnsent(planId: number, round: number | null) {
  const [unsent, setUnsentState] = useState<Unsent>(() => unsentByPlan.get(planId) ?? { round, answers: [], text: '' });
  const current = unsent.round === round ? unsent : { round, answers: [], text: unsent.text };
  const setUnsent = (change: Partial<Unsent>) => {
    const next = { ...current, ...change };
    if (next.text === '' && next.answers.every((a) => !a?.trim())) unsentByPlan.delete(planId);
    else unsentByPlan.set(planId, next);
    setUnsentState(next);
  };
  return [current, setUnsent] as const;
}

function Chat({ plan, repo }: { plan: Plan; repo: string }) {
  const round = openRound(plan);
  const [{ answers, text }, setUnsent] = useUnsent(plan.id, round?.number ?? null);
  const action = useAction();
  const end = useRef<HTMLDivElement>(null);
  const closed = plan.status === 'publishing' || plan.status === 'approved' || plan.status === 'cancelled';
  const paused = plan.status === 'paused';

  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [plan.messages.length, plan.status]);

  // One part per question: the user's own words, or (when sending answers) yes to the recommendation.
  function reply(withDefaults: boolean): string {
    const parts = round
      ? round.questions.flatMap((q, i) => {
          const answer = answers[i]?.trim() || (withDefaults ? `Yes: ${q.recommended}` : '');
          return answer ? [`Q${i + 1}. ${q.question}\n${answer}`] : [];
        })
      : [];
    if (text.trim()) parts.push(text.trim());
    return parts.join('\n\n');
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const body = reply(true);
    if (!body) return;
    if (await action.run(() => api.replyToPlan(plan.id, { text: body }))) setUnsent({ answers: [], text: '' });
  }

  // Whatever the user typed goes along with the command, never dropped.
  async function justDraft() {
    const body = reply(false);
    if (await action.run(() => api.replyToPlan(plan.id, { justDraft: true, ...(body ? { text: body } : {}) }))) {
      setUnsent({ answers: [], text: '' });
    }
  }

  const placeholder = paused
    ? 'Paused for quota: type now, send once it resumes…'
    : plan.status === 'drafted'
      ? 'Ask for a structural change (split, merge, reorder, rewrite)…'
      : plan.status === 'failed'
        ? 'Reply to try the turn again…'
        : round
          ? 'Anything else to tell the Planner (optional)…'
          : 'Reply to the Planner…';

  return (
    <section className="flex min-h-0 flex-col border-r border-line" aria-label="Planner chat">
      <div className="flex items-center gap-3 border-b border-line px-6 py-3">
        <span className="grid size-9 flex-none place-items-center rounded-lg bg-violet-400/15 text-violet-300">
          <Icon name="chat" />
        </span>
        <div className="min-w-0">
          <div className="truncate font-bold">Planner · {planTitle(plan)}</div>
          <div className="text-xs text-mute">
            {tierLabel(plan.tier)} · read-only on {repo}
            {plan.seedIssueNumber !== undefined && ` · from issue #${plan.seedIssueNumber}`}
          </div>
        </div>
        <span className="ml-auto">
          <PlanStatusPill status={plan.status} />
        </span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-auto px-6 py-5">
        {plan.messages.map((message, i) => (
          <Message key={i} message={message} />
        ))}
        {plan.status === 'thinking' && <p className="blink text-sm text-mute">The Planner is working…</p>}
        {paused && (
          <p className="text-sm text-orange-300">
            Paused: the Planner's Agent is near its quota limit. Planning waits rather than moving to a weaker model, and picks up by itself once quota frees.
          </p>
        )}
        <div ref={end} />
      </div>

      {!closed && (
        <form onSubmit={send} className="grid gap-2.5 border-t border-line px-6 py-4">
          {round && (
            <div className="grid gap-2">
              <div className="text-xs font-semibold text-violet-300">Round {round.number}: your answers (blank means yes to the recommendation)</div>
              {round.questions.map((q, i) => (
                <label key={i} className="grid gap-1 text-sm">
                  <span className="truncate text-zinc-300" title={q.question}>
                    Q{i + 1}. {q.question}
                  </span>
                  <input
                    className={field}
                    value={answers[i] ?? ''}
                    placeholder={`Yes: ${q.recommended}`}
                    onChange={(e) => setUnsent({ answers: Object.assign([...answers], { [i]: e.target.value }) })}
                  />
                </label>
              ))}
            </div>
          )}
          <textarea
            className={`${field} min-h-16`}
            value={text}
            onChange={(e) => setUnsent({ text: e.target.value })}
            placeholder={placeholder}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) e.currentTarget.form?.requestSubmit();
            }}
          />
          <div className="flex items-center gap-2">
            <button
              className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-semibold hover:bg-blue-500 disabled:opacity-40"
              disabled={action.busy || plan.status === 'thinking' || paused || (!round && !text.trim())}
            >
              {round ? 'Send answers' : 'Send'}
            </button>
            <button
              type="button"
              className={button}
              onClick={justDraft}
              disabled={action.busy || paused}
              title="No more questions: the Planner drafts the whole Plan now"
            >
              Just draft it
            </button>
            {action.error && <span role="alert" className="text-sm text-red-300">{action.error}</span>}
          </div>
        </form>
      )}
    </section>
  );
}

function Message({ message }: { message: PlanMessage }) {
  if (message.from === 'user') {
    return (
      <div className="ml-auto max-w-[85%] whitespace-pre-wrap rounded-xl border border-[#2b4c78] bg-[#1e3a5f] px-3.5 py-2.5 text-[13.5px]">
        {message.justDraft && <div className="mb-1 text-xs font-semibold text-blue-300">Just draft it</div>}
        {message.text}
      </div>
    );
  }
  return (
    <div className="max-w-[85%] rounded-xl border border-line bg-card px-3.5 py-2.5 text-[13.5px]">
      <div className="whitespace-pre-wrap">{message.text}</div>
      {message.round && (
        <div className="mt-2 grid gap-2">
          <div className="text-xs font-semibold text-violet-300">Round {message.round.number}</div>
          {message.round.questions.map((q, i) => (
            <div key={i} className="rounded-lg border border-violet-400/35 bg-violet-400/5 px-3 py-2">
              <div className="font-semibold">
                Q{i + 1} · {q.question}
              </div>
              {q.recommended && <div className="mt-1 text-[12.5px] text-violet-300">➡ Recommend: {q.recommended}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// A text the user can fix directly; saved when it loses focus. Until the save
// succeeds the field stays marked unsaved (and reports it, so Approve waits); a
// failed save keeps the user's text with the error. A live update replaces the
// text only while it holds no unsaved edit.
function EditableText({ value, onSave, onUnsavedChange, disabled, multiline, className, label }: {
  value: string;
  onSave: (value: string) => Promise<unknown>;
  onUnsavedChange: (label: string, unsaved: boolean) => void;
  disabled: boolean;
  multiline?: boolean;
  className?: string;
  label: string;
}) {
  const [text, setText] = useState(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const unsaved = text !== value;
  // The last server value this field showed: text still equal to it holds no edit.
  const shown = useRef(value);

  useEffect(() => {
    setText((current) => (current === shown.current ? value : current));
    shown.current = value;
  }, [value]);

  useEffect(() => {
    onUnsavedChange(label, unsaved || saving);
    if (!unsaved) setError(undefined);
  }, [label, unsaved, saving, onUnsavedChange]);
  useEffect(() => () => onUnsavedChange(label, false), [label, onUnsavedChange]);

  async function save() {
    if (!unsaved || saving) return;
    if (!multiline && !text.trim()) {
      setText(value); // a title can't be empty: put it back
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      await onSave(text);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  const mark = error ? 'border-red-400' : unsaved ? 'border-amber-300/70' : '';
  const props = {
    'aria-label': label,
    'aria-invalid': error ? true : undefined,
    className: `${field} w-full ${mark} ${className ?? ''}`,
    value: text,
    disabled,
    onBlur: () => void save(),
    onChange: (e: { target: { value: string } }) => setText(e.target.value),
  };
  return (
    <div className="grid gap-1">
      {multiline ? <textarea {...props} /> : <input {...props} />}
      {(unsaved || error) && (
        <div className={`flex items-center gap-2 text-xs ${error ? 'text-red-300' : 'text-amber-300'}`} role={error ? 'alert' : undefined}>
          {error ? `Not saved: ${error}` : saving ? 'Saving…' : 'Unsaved'}
          {error && (
            <button type="button" className="underline" onClick={() => void save()} disabled={disabled || saving}>
              Retry
            </button>
          )}
          {!saving && (
            <button type="button" className="underline" onClick={() => setText(value)}>
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Draft({ plan, repo, ladder, onDiscarded }: { plan: Plan; repo: string; ladder: ModelTier[]; onDiscarded: () => void }) {
  const action = useAction();
  const draft = plan.draft;
  const canEdit = editable(plan) && !action.busy;
  const edit = (change: EditPlanDraftRequest) => void action.run(() => api.editPlanDraft(plan.id, change));
  const save = (change: EditPlanDraftRequest) => api.editPlanDraft(plan.id, change);
  // Text fields holding an edit the server doesn't have yet. Approve waits for them,
  // so it never publishes an older draft than the one on screen.
  const [unsaved, setUnsaved] = useState<ReadonlySet<string>>(new Set());
  const onUnsavedChange = useCallback((label: string, isUnsaved: boolean) => {
    setUnsaved((current) => {
      if (current.has(label) === isUnsaved) return current;
      const next = new Set(current);
      if (isUnsaved) next.add(label);
      else next.delete(label);
      return next;
    });
  }, []);
  const oneWay = draft?.tickets.filter((t) => t.door === 'one-way').length ?? 0;
  const indexOf = new Map(draft?.tickets.map((t, i) => [t.key, i + 1]));

  async function cancel() {
    if (!confirm('Cancel this Plan? Every unmerged Ticket is cancelled, its Run stopped and its pull request closed with a comment, and the Spec issue is closed.')) return;
    await action.run(() => api.cancelPlan(plan.id));
  }

  async function discard() {
    const question = plan.amendsPlanId !== undefined && plan.status === 'publishing'
      ? 'Discard this amendment? Its approval is unfinished: whatever it already changed on GitHub stays, and the Tickets it held take their text, Model Tier and door from GitHub before they are released.'
      : plan.status === 'publishing'
        ? 'Discard this Plan? Its approval is unfinished: the issues it already created stay on GitHub, and nothing is queued.'
        : 'Discard this Plan draft and its chat? Nothing is on GitHub yet, so nothing there changes.';
    if (!confirm(question)) return;
    const result = await action.run(() => api.discardPlan(plan.id));
    if (!result) return;
    if (result.leftOnGitHub.length > 0) {
      alert(`Left on GitHub: ${result.leftOnGitHub.map((i) => `${i.owner}/${i.name}#${i.number}`).join(', ')}`);
    }
    onDiscarded();
  }

  async function amend() {
    const text = prompt("What should change in this Plan? Only Tickets that haven't started can change.");
    if (!text?.trim()) return;
    const amendment = await action.run(() => api.amendPlan(plan.id, { text }));
    if (amendment) window.location.hash = `#/planner/${amendment.id}`;
  }

  return (
    <section className="flex min-h-0 flex-col" aria-label="Plan draft">
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-6 py-5">
        <div className="flex items-center gap-2">
          <b className="text-base">{plan.amendsPlanId === undefined ? 'Plan draft' : `Amendment of Plan ${plan.amendsPlanId}`}</b>
          {plan.status === 'approved' || plan.status === 'cancelled' ? (
            <span className="rounded-md bg-violet-400/10 px-2 py-0.5 text-xs font-semibold text-violet-300">on GitHub</span>
          ) : (
            <span className="rounded-md bg-amber-400/10 px-2 py-0.5 text-xs font-semibold text-amber-300">not on GitHub yet</span>
          )}
          <span className="ml-auto text-xs text-mute">
            {plan.status === 'thinking' ? 'the Planner is redrawing it…' : 'updates as you answer'}
          </span>
        </div>

        {plan.diff && <AmendmentDiff diff={plan.diff} />}

        {!draft ? (
          <p className="text-sm text-mute">The draft appears here as soon as the Planner can write one.</p>
        ) : (
          <>
            <div className="grid gap-2 rounded-xl border border-line bg-panel p-4">
              <b className="text-sm">Spec</b>
              <EditableText label="Spec title" value={draft.spec.title} disabled={!canEdit} className="font-semibold" onUnsavedChange={onUnsavedChange} onSave={(title) => save({ spec: { title } })} />
              <EditableText label="Spec body" value={draft.spec.body} disabled={!canEdit} multiline className="min-h-32 text-[13px]" onUnsavedChange={onUnsavedChange} onSave={(body) => save({ spec: { body } })} />
            </div>

            <b className="text-sm">
              {draft.tickets.length} Ticket{draft.tickets.length === 1 ? '' : 's'} · {oneWay} one-way
            </b>
            <ol className="grid">
              {draft.tickets.map((ticket, i) => {
                const tiers = ladder.some((t) => tierKey(t) === tierKey(ticket.tier)) ? ladder : [ticket.tier, ...ladder];
                return (
                  <li key={ticket.key} className="grid grid-cols-[24px_1fr] gap-x-2.5 gap-y-1.5 border-t border-line py-3 text-[13px]">
                    <span className="pt-1.5 text-dim">{i + 1}</span>
                    <div className="grid gap-1.5">
                      <EditableText label={`Ticket ${i + 1} title`} value={ticket.title} disabled={!canEdit} className="font-semibold" onUnsavedChange={onUnsavedChange} onSave={(title) => save({ ticket: { key: ticket.key, title } })} />
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          aria-label={`Ticket ${i + 1} Model Tier`}
                          className={`${field} py-1 text-xs`}
                          value={tierKey(ticket.tier)}
                          disabled={!canEdit}
                          onChange={(e) => {
                            const tier = tiers.find((t) => tierKey(t) === e.target.value);
                            if (tier) edit({ ticket: { key: ticket.key, tier: { agent: tier.agent, model: tier.model, effort: tier.effort } } });
                          }}
                        >
                          {tiers.map((t) => (
                            <option key={tierKey(t)} value={tierKey(t)}>
                              {tierLabel(t)}
                            </option>
                          ))}
                        </select>
                        <select
                          aria-label={`Ticket ${i + 1} door`}
                          className={`${field} py-1 text-xs ${ticket.door === 'one-way' ? 'text-amber-300' : 'text-green-300'}`}
                          value={ticket.door}
                          disabled={!canEdit}
                          onChange={(e) => edit({ ticket: { key: ticket.key, door: e.target.value as Door } })}
                        >
                          <option value="two-way">two-way</option>
                          <option value="one-way">one-way</option>
                        </select>
                        {ticket.blockedBy.length > 0 && (
                          <span className="text-xs text-mute">after {ticket.blockedBy.map((key) => indexOf.get(key) ?? key).join(', ')}</span>
                        )}
                      </div>
                      <div className="text-xs text-mute">{ticket.tierReason || 'Model Tier set by you'}</div>
                      <details>
                        <summary className="cursor-pointer text-xs text-zinc-400">Ticket body</summary>
                        <EditableText label={`Ticket ${i + 1} body`} value={ticket.body} disabled={!canEdit} multiline className="mt-1.5 min-h-28" onUnsavedChange={onUnsavedChange} onSave={(body) => save({ ticket: { key: ticket.key, body } })} />
                      </details>
                    </div>
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2.5 border-t border-line px-6 py-3.5">
        {plan.status === 'approved' || plan.status === 'cancelled' ? (
          <>
            {plan.status === 'approved' ? (
              <span className="text-sm text-violet-300">Approved.</span>
            ) : (
              <span className="text-sm text-mute">Cancelled.</span>
            )}
            {plan.specIssue && (
              <a
                className="text-sm text-blue-400 underline"
                href={`https://github.com/${plan.specIssue.owner}/${plan.specIssue.name}/issues/${plan.specIssue.number}`}
                target="_blank"
                rel="noreferrer"
              >
                Spec #{plan.specIssue.number}
              </a>
            )}
            <a className="text-sm text-blue-400 underline" href="#/tickets">
              See its Tickets
            </a>
            {plan.status === 'approved' && plan.amendedByPlanId === undefined && (
              <>
                <button className={`${button} ml-auto`} disabled={action.busy} onClick={() => void amend()}>
                  Amend plan
                </button>
                <button className={button} disabled={action.busy} onClick={() => void cancel()}>
                  Cancel plan
                </button>
              </>
            )}
            {plan.amendedByPlanId !== undefined && (
              <a className="ml-auto text-sm text-blue-400 underline" href={`#/planner/${plan.amendedByPlanId}`}>
                Amended by Plan {plan.amendedByPlanId}
              </a>
            )}
            {action.error && <span role="alert" className="text-sm text-red-300">{action.error}</span>}
          </>
        ) : (
          <>
            <button
              className="rounded-md bg-green-600 px-3 py-1.5 text-sm font-semibold hover:bg-green-500 disabled:opacity-40"
              disabled={action.busy || !draft || unsaved.size > 0 || (plan.diff?.refused.length ?? 0) + (plan.diff?.conflicts.length ?? 0) > 0 || (plan.status !== 'drafted' && plan.status !== 'publishing')}
              onClick={() => void action.run(() => api.approvePlan(plan.id))}
              title={
                unsaved.size > 0
                  ? 'Save or undo your edits to the draft first'
                  : plan.status === 'asking'
                    ? 'Answer the open round or say "just draft it" first'
                    : undefined
              }
            >
              {plan.status === 'publishing' ? 'Retry approval' : plan.amendsPlanId === undefined ? 'Approve plan' : 'Approve amendment'}
            </button>
            <button
              className={button}
              disabled={action.busy}
              onClick={discard}
            >
              {plan.amendsPlanId === undefined ? 'Discard' : 'Discard amendment'}
            </button>
            {action.error ? (
              <span role="alert" className="text-sm text-red-300">{action.error}</span>
            ) : plan.approvalError ? (
              <span role="alert" className="text-sm text-red-300">Approval failed: {plan.approvalError}</span>
            ) : unsaved.size > 0 ? (
              <span className="ml-auto text-xs text-amber-300">Unsaved edits: approve once they are saved or undone</span>
            ) : (
              draft && (
                <span className="ml-auto text-xs text-mute">
                  {plan.diff
                    ? `Applies the diff to ${repo}`
                    : `Posts the Spec + ${draft.tickets.length} sub-issue${draft.tickets.length === 1 ? '' : 's'} to ${repo}`}
                </span>
              )
            )}
          </>
        )}
      </div>
    </section>
  );
}

// What approving an amendment changes on GitHub, against the live Plan.
function AmendmentDiff({ diff }: { diff: PlanDiff }) {
  const rows: { mark: string; style: string; text: string }[] = [
    ...(diff.spec ? [{ mark: '~', style: 'text-amber-300', text: 'Spec text' }] : []),
    ...diff.added.map((t) => ({ mark: '+', style: 'text-green-300', text: `${t.key} ${t.title} (new issue)` })),
    ...diff.changed.map((t) => ({ mark: '~', style: 'text-amber-300', text: `#${t.issueNumber} ${t.title}: ${t.fields.join(', ')}` })),
    ...diff.removed.map((t) => ({ mark: '-', style: 'text-red-300', text: `#${t.issueNumber} ${t.title} (closed)` })),
    ...diff.addedEdges.map((e) => ({ mark: '+', style: 'text-green-300', text: `${e.key} after ${e.blockedBy}` })),
    ...diff.removedEdges.map((e) => ({ mark: '-', style: 'text-red-300', text: `${e.key} after ${e.blockedBy}` })),
  ];
  return (
    <div className="grid gap-1.5 rounded-xl border border-line bg-panel p-4 text-[13px]" aria-label="Amendment diff">
      <b className="text-sm">Changes to the live Plan</b>
      {rows.length === 0 ? (
        <span className="text-mute">No changes yet.</span>
      ) : (
        <ul className="grid gap-0.5 font-mono text-xs">
          {rows.map((row, i) => (
            <li key={i} className={row.style}>
              {row.mark} {row.text}
            </li>
          ))}
        </ul>
      )}
      {[...diff.refused, ...diff.conflicts].map((r, i) => (
        <p key={i} role="alert" className="text-xs text-red-300">{r.reason}</p>
      ))}
    </div>
  );
}
