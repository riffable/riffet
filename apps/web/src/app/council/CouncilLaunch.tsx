import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { isModelChatBackendId,
  COUNCIL_BUDGET,
  type CouncilAgent,
  type CouncilCreateRequest,
  type CouncilFormat,
  type CouncilReviewTask,
  type CouncilRhythm,
  type CouncilRole,
  type CouncilSummary,
  type NativeBackendCatalogEntry,
} from '@contracts';
import { Button } from '@/components/ui/button';
import { Segmented, Select } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { IconPlus, IconX } from '@/components/icons';
import { Composer } from '../session/Composer';
import { LEAD_ROLES, useCouncilLabels } from './model';
import { Halo, SeatMark } from './Speech';
import { cn } from '@/lib/utils';
import { useSettings } from '../state/stores';
import { SeatPicker, seatAgents, startingAgent } from './SeatPicker';

interface DraftSeat { key: string; role: CouncilRole; model?: CouncilAgent; task?: CouncilReviewTask }

/** Seat roles per format, in the order they are listed, with how many of each. */
const ROLES: Record<CouncilFormat, Array<{ role: CouncilRole; min: number; max: number; initial: number }>> = {
  ld: [{ role: 'pro', min: 1, max: 1, initial: 1 }, { role: 'con', min: 1, max: 1, initial: 1 }, { role: 'judge', min: 1, max: 1, initial: 1 }],
  roundtable: [{ role: 'debater', min: 2, max: 6, initial: 3 }, { role: 'moderator', min: 1, max: 1, initial: 1 }],
  prism: [{ role: 'participant', min: 2, max: 4, initial: 3 }, { role: 'observer', min: 1, max: 1, initial: 1 }],
  review: [{ role: 'reviewer', min: 1, max: 4, initial: 3 }, { role: 'editor', min: 1, max: 1, initial: 1 }],
};
const TASKS: CouncilReviewTask[] = ['correct', 'augment', 'diagnose', 'restructure'];
const FORMATS: CouncilFormat[] = ['ld', 'roundtable', 'prism', 'review'];
const ROUND_CHOICES = Array.from({ length: COUNCIL_BUDGET.maxRounds - COUNCIL_BUDGET.minRounds + 1 }, (_, i) => String(COUNCIL_BUDGET.minRounds + i));

let seatKey = 0;
const nextKey = () => `seat-${seatKey += 1}`;

/**
 * The seats a format starts with: those of its last discussion, where their Agents are still there, else the
 * available Agents in turn.
 */
function initialSeats(format: CouncilFormat, models: CouncilAgent[], previous?: CouncilSummary, still?: (agent: CouncilAgent) => CouncilAgent | undefined): DraftSeat[] {
  if (previous?.seats.length) {
    return previous.seats.map((seat, at) => {
      const model = still?.(seat.model) ?? (models.length ? models[at % models.length] : undefined);
      return { key: nextKey(), role: seat.role, ...(model ? { model } : {}), ...(seat.task ? { task: seat.task } : {}) };
    });
  }
  const seats: DraftSeat[] = [];
  let at = 0;
  for (const rule of ROLES[format]) {
    for (let i = 0; i < rule.initial; i += 1) {
      const model = models.length ? models[at % models.length] : undefined;
      at += 1;
      seats.push({ key: nextKey(), role: rule.role, ...(model ? { model } : {}), ...(rule.role === 'reviewer' ? { task: TASKS[i % TASKS.length] } : {}) });
    }
  }
  return seats;
}

export function CouncilLaunch({ backends, recent, onCreate, onOpenProviderSettings, onError, children }: {
  backends: readonly NativeBackendCatalogEntry[];
  /** The discussions held so far, newest first; undefined until read. Each format starts from its last one. */
  recent: readonly CouncilSummary[] | undefined;
  onCreate: (request: CouncilCreateRequest) => Promise<boolean>;
  onOpenProviderSettings: () => void;
  onError: (message: string) => void;
  /** Under the seats, in the same column: the discussions held so far. */
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const labels = useCouncilLabels();
  // Seats start on the available Agents in turn, so a discussion seats different ones unless the reader picks
  // otherwise; quick chat only when no Agent is there.
  const agents = seatAgents(backends);
  const workers = agents.some((entry) => !isModelChatBackendId(entry.backendId)) ? agents.filter((entry) => !isModelChatBackendId(entry.backendId)) : agents;
  const nativeBackendDefaults = useSettings((settings) => settings.nativeBackendDefaults);
  const auxiliaryModels = useSettings((settings) => settings.auxiliaryModels);
  const enterBehavior = useSettings((settings) => settings.composerEnterBehavior);
  const models: CouncilAgent[] = workers.map((entry) => startingAgent(entry, { nativeBackendDefaults, auxiliaryModels }));
  const [format, setFormat] = useState<CouncilFormat>('ld');
  const [seats, setSeats] = useState<Partial<Record<CouncilFormat, DraftSeat[]>>>({});
  const [rounds, setRounds] = useState<Partial<Record<CouncilFormat, number>>>({});
  const [rhythms, setRhythms] = useState<Partial<Record<CouncilFormat, CouncilRhythm>>>({});
  const [busy, setBusy] = useState(false);

  const agentKey = models.map((model) => `${model.backendId}:${model.profileId}:${model.model ?? ''}`).join(',');
  const listed = recent !== undefined;
  // The page opens on the format last used, once the discussions are read.
  const opened = useRef(false);
  useEffect(() => {
    if (!listed || opened.current) return;
    opened.current = true;
    const last = recent[0];
    if (!last) return;
    setFormat(last.format);
  }, [listed]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // The last discussions are read first, so a format does not open on Agents in turn and then jump to its last seats.
    if (!listed) return;
    const previous = recent.find((item) => item.format === format);
    if (previous && rounds[format] === undefined) setRounds((current) => ({ ...current, [format]: previous.maxRounds }));
    if (previous && rhythms[format] === undefined) setRhythms((current) => ({ ...current, [format]: previous.rhythm }));
    setSeats((current) => {
      const drafted = current[format];
      // A seat that named no model (a discussion from before seats named one) takes what its Agent would start on now.
      const still = (agent: CouncilAgent) => {
        const entry = agents.find((item) => item.backendId === agent.backendId);
        if (!entry) return undefined;
        return agent.model && entry.profiles.some((profile) => profile.id === agent.profileId) ? agent : startingAgent(entry, { nativeBackendDefaults, auxiliaryModels }, agent.profileId);
      };
      if (!drafted) return { ...current, [format]: initialSeats(format, models, previous, still) };
      // Seats drafted before the Agents were known take them now, in turn, as they would have at first.
      if (!models.length || drafted.every((seat) => seat.model)) return current;
      return { ...current, [format]: drafted.map((seat, at) => seat.model ? seat : { ...seat, model: models[at % models.length]! }) };
    });
  }, [format, agentKey, listed]); // eslint-disable-line react-hooks/exhaustive-deps

  // Until the seats are drafted, the stage stands with the format's opening seats, their Agents and models skeletons.
  const pending = seats[format] === undefined;
  const list = seats[format] ?? ROLES[format].flatMap((rule) => Array.from({ length: rule.initial }, (_, i): DraftSeat => ({ key: `pending-${rule.role}-${i}`, role: rule.role })));
  const setList = (next: DraftSeat[]) => setSeats((current) => ({ ...current, [format]: next }));
  const roundCount = rounds[format] ?? (format === 'ld' ? 4 : 3);
  const rhythm = rhythms[format] ?? 'pause';
  const noModels = backends.length > 0 && agents.length === 0;
  const ready = list.length > 0 && list.every((seat) => seat.model);

  const submit = async (text: string): Promise<boolean> => {
    if (!ready || busy) return false;
    setBusy(true);
    try {
      return await onCreate({
        format,
        topic: format === 'review' ? '' : text.trim(),
        ...(format === 'review' ? { document: text.trim() } : {}),
        seats: list.map((seat) => ({ role: seat.role, model: seat.model!, ...(seat.task ? { task: seat.task } : {}) })),
        ...(format === 'ld' || format === 'roundtable' ? { maxRounds: roundCount } : {}),
        rhythm,
      });
    } finally {
      setBusy(false);
    }
  };

  const pickerProps = (seat: DraftSeat) => ({
    backends: agents,
    value: seat.model,
    disabled: busy,
    onChange: (model: CouncilAgent) => setList(list.map((item) => (item.key === seat.key ? { ...item, model } : item))),
  });
  const speakerCard = (seat: DraftSeat | undefined, removable = false) => seat && (
    <div key={seat.key} role="group" aria-label={labels.roleOf(seat.role)} className="relative isolate flex min-w-0 flex-col overflow-hidden rounded-card bg-subtle">
      {seat.model && <Halo backend={seat.model.backendId} className="-inset-y-full -left-1/2 w-full opacity-70" />}
      <div className="relative flex flex-1 flex-col items-start justify-center gap-2 p-3.5 @md:min-h-22 @md:flex-row @md:items-center @md:justify-start @md:gap-3 @md:p-4 @3xl:min-h-26 @3xl:gap-4 @3xl:px-6 @3xl:py-5">
        {pending ? <Skeleton className="size-8 shrink-0 rounded-control" />
          : seat.model && <SeatMark backend={seat.model.backendId} size={32} />}
        <div className="flex w-full min-w-0 flex-col items-start gap-0.5 @md:flex-1">
          <span className="text-xs font-medium text-fg-3">{labels.roleOf(seat.role)}</span>
          {pending ? <div className="flex h-7 w-full items-center"><Skeleton className="h-4 w-full max-w-28 rounded-piece" /></div>
            : <SeatPicker {...pickerProps(seat)} card />}
        </div>
        {removable && !pending && (
          <Button size="icon-sm" variant="quiet" disabled={busy} className="absolute top-1 right-1 no-hover:size-11 @md:relative @md:top-auto @md:right-auto" aria-label={t`移除`} onClick={() => setList(list.filter((item) => item.key !== seat.key))}><IconX /></Button>
        )}
      </div>
      {seat.role === 'reviewer' && (
        <div className="flex min-w-0 px-3.5 pb-3.5 @md:px-4 @md:pb-4 @3xl:px-6">
          {pending ? <Skeleton className="h-7 w-full max-w-48 rounded-control" /> : (
            <Segmented
              size="xs"
              ariaLabel={t`审阅角度`}
              value={seat.task ?? 'correct'}
              onChange={(task) => setList(list.map((item) => (item.key === seat.key ? { ...item, task } : item)))}
              options={TASKS.map((task) => ({ value: task, label: labels.task(task) }))}
            />
          )}
        </div>
      )}
    </div>
  );

  const lead = list.find((seat) => LEAD_ROLES.has(seat.role));
  const stage = format === 'ld' ? (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-stretch gap-2 @md:gap-4 @3xl:gap-6">
      {speakerCard(list.find((seat) => seat.role === 'pro'))}
      <span className="self-center text-xs font-medium italic text-fg-4 @md:text-sm" aria-hidden>VS</span>
      {speakerCard(list.find((seat) => seat.role === 'con'))}
    </div>
  ) : (
    <div className={cn('grid gap-3 @md:grid-cols-2 @3xl:gap-4', format !== 'review' && '@4xl:grid-cols-3')}>
      {ROLES[format].filter((rule) => !LEAD_ROLES.has(rule.role)).flatMap((rule) => {
        const ofRole = list.filter((seat) => seat.role === rule.role);
        return [
          ...ofRole.map((seat) => speakerCard(seat, ofRole.length > rule.min)),
          ofRole.length < rule.max && (
            <Button
              key={`add-${rule.role}`}
              variant="quiet"
              disabled={busy || pending}
              className="h-auto min-h-14 rounded-card border border-dashed border-line"
              onClick={() => {
                const model = models[list.length % Math.max(1, models.length)];
                const seat: DraftSeat = { key: nextKey(), role: rule.role, ...(model ? { model } : {}), ...(rule.role === 'reviewer' ? { task: TASKS[ofRole.length % TASKS.length] } : {}) };
                const last = list.findLastIndex((item) => item.role === rule.role);
                setList([...list.slice(0, last + 1), seat, ...list.slice(last + 1)]);
              }}
            >
              <IconPlus /><span>{labels.roleOf(rule.role)}</span>
            </Button>
          ),
        ];
      })}
    </div>
  );

  return (
    <div className="@container">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 pt-5 pb-16 @lg:gap-8 @lg:px-6 @lg:pt-8 @3xl:gap-10 @3xl:px-10 @3xl:pt-12 @5xl:pt-16">
        <div className="flex min-w-0 flex-col gap-3 @lg:gap-4 @3xl:gap-5">
          <Segmented
            size="xs"
            ariaLabel={t`协作方式`}
            className="self-start"
            value={format}
            onChange={setFormat}
            options={FORMATS.map((value) => ({ value, label: labels.format(value) }))}
          />

          {noModels && (
            <Notice tone="warning" action={<Button size="xs" variant="secondary" onClick={onOpenProviderSettings}><Trans>前往配置</Trans></Button>}>
              <Trans>没有可用的 Agent</Trans>
            </Notice>
          )}

          <Composer
            key={format}
            variant="hero"
            autoFocus
            projectId=""
            draftKey={`council:${format}`}
            windowDrop={false}
            attachmentsAllowed={false}
            fileMentions={false}
            referencesEnabled={false}
            persistReferences={false}
            references={[]}
            onReferencesChange={() => {}}
            placeholder={{ ld: t`辩题，例如：首版应当先做 Web 端`, roundtable: t`要讨论的问题`, prism: t`要多角度回答的问题`, review: t`粘贴要审阅的文档或方案` }[format]}
            enterBehavior={enterBehavior}
            disabled={busy}
            submitDisabled={!ready || busy}
            onSubmit={(text) => submit(text)}
            onError={onError}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-4 @3xl:gap-6" aria-busy={pending || undefined}>
          {stage}
          <div className="grid min-w-0 gap-3 @xl:grid-cols-[minmax(0,1fr)_auto] @xl:items-center @xl:gap-x-6">
            {lead && (
              <div role="group" aria-label={labels.roleOf(lead.role)} className="flex max-w-full min-w-0 items-center gap-1">
                <span className="shrink-0 text-xs font-medium text-fg-3">{labels.roleOf(lead.role)}</span>
                {pending ? <Skeleton className="h-7 w-32 rounded-control" /> : <SeatPicker {...pickerProps(lead)} />}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-3">
              {(format === 'ld' || format === 'roundtable') && (
                <Select
                  label={t`轮数`}
                  className="w-28"
                  value={String(roundCount)}
                  onChange={(value) => setRounds((current) => ({ ...current, [format]: Number(value) }))}
                  options={ROUND_CHOICES.map((value) => ({ value, label: t`最多 ${value} 轮` }))}
                />
              )}
              <Segmented
                size="xs"
                ariaLabel={t`节奏`}
                value={rhythm}
                onChange={(value) => setRhythms((current) => ({ ...current, [format]: value }))}
                options={[{ value: 'pause', label: t`每轮暂停` }, { value: 'auto', label: t`自动进行` }]}
              />
            </div>
          </div>
        </div>
        {children && <div className="@3xl:mt-4">{children}</div>}
      </div>
    </div>
  );
}
