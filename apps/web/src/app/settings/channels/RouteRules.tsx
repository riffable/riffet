import { useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentMember, ChannelHandler, ChannelRoute, NativeBackendCatalogEntry, NativeBackendId } from '@contracts';
import { IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/controls';
import type { AgentModelValue } from '../../session/agentModelChoice';
import { AgentModelField } from '../AgentModelField';
import { SettingsRow } from '../SettingsLayout';

const WORD_END = /[A-Za-z0-9_]$/;
const RESERVED = new Set(['/new', '/stop', '/model', '/status', '/help', '/bind']);
const prefixKey = (value: string) => {
  const trimmed = value.trim();
  return WORD_END.test(trimmed) ? trimmed.toLowerCase() : trimmed;
};

function choiceOf(handler: ChannelHandler | undefined): AgentModelValue | undefined {
  return handler?.backendId
    ? {
      backendId: handler.backendId as NativeBackendId,
      ...(handler.profileId ? { profileId: handler.profileId } : {}),
      ...(handler.model ? { model: handler.model } : {}),
    }
    : undefined;
}

function handlerFromPicked(
  picked: AgentModelValue,
  members: readonly AgentMember[],
  backends: readonly NativeBackendCatalogEntry[],
): ChannelHandler {
  const runs = {
    backendId: picked.backendId,
    ...(picked.profileId ? { profileId: picked.profileId } : {}),
    ...(picked.model ? { model: picked.model } : {}),
  };
  if (!picked.memberId) return { kind: 'agent', ...runs };
  const target = members.find((member) => member.id === picked.memberId)?.target;
  const defaultProfile = backends.find((entry) => entry.backendId === picked.backendId)?.profiles.find((profile) => profile.isDefault)?.id;
  const isOwn = Boolean(target?.backendId)
    && target!.backendId === picked.backendId
    && (target!.profileId ?? defaultProfile) === (picked.profileId ?? defaultProfile)
    && (target!.model ?? '') === (picked.model ?? '');
  return isOwn ? { kind: 'member', memberId: picked.memberId } : { kind: 'member', memberId: picked.memberId, ...runs };
}

/**
 * Prefix-triggered routing rows: maps a message prefix (e.g. `/dev`) to a team member or Agent.
 * On a chat (`inherited` given), bot routes are shown alongside chat overrides; overriding a bot
 * prefix adds a chat-local route with the same prefix, and removing it falls back to the bot.
 */
export function RouteRules({
  routes,
  inherited,
  projectId,
  backends,
  members,
  busy,
  onSave,
}: {
  routes: readonly ChannelRoute[] | undefined;
  inherited?: readonly ChannelRoute[];
  projectId: string;
  backends: readonly NativeBackendCatalogEntry[];
  members: readonly AgentMember[];
  busy: boolean;
  onSave: (next: ChannelRoute[] | null) => void;
}) {
  const { t } = useLingui();
  const [draftPrefix, setDraftPrefix] = useState('');
  const [draftHandler, setDraftHandler] = useState<ChannelHandler>();
  const [error, setError] = useState('');

  const own = routes ?? [];
  const ownKeys = new Set(own.map((route) => prefixKey(route.prefix)));
  const fromBot = (inherited ?? []).filter((route) => !ownKeys.has(prefixKey(route.prefix)));

  const commitOwn = (next: ChannelRoute[]) => {
    setError('');
    onSave(next.length ? next : null);
  };

  const updateRoute = (prefix: string, picked: AgentModelValue) => {
    const key = prefixKey(prefix);
    const handler = handlerFromPicked(picked, members, backends);
    const exists = own.some((route) => prefixKey(route.prefix) === key);
    const next = exists
      ? own.map((route) => prefixKey(route.prefix) === key ? { ...route, handler } : route)
      : [...own, { prefix, handler }];
    commitOwn(next);
  };

  const removeRoute = (prefix: string) => {
    const key = prefixKey(prefix);
    commitOwn(own.filter((route) => prefixKey(route.prefix) !== key));
  };

  const addRoute = () => {
    const prefix = draftPrefix.trim();
    if (!prefix) return;
    if (prefix.length > 32) { setError(t`前缀最多 32 个字符`); return; }
    if (/\s/.test(prefix)) { setError(t`前缀不能包含空格`); return; }
    if (prefix === '/' || RESERVED.has(prefix.toLowerCase())) { setError(t`${prefix} 为内置命令，请换一个前缀`); return; }
    if (ownKeys.has(prefixKey(prefix))) { setError(t`前缀 ${prefix} 已存在`); return; }
    if (!draftHandler) { setError(t`请选择执行者`); return; }
    commitOwn([...own, { prefix, handler: draftHandler }]);
    setDraftPrefix('');
    setDraftHandler(undefined);
  };

  const renderField = (
    handler: ChannelHandler | undefined,
    placeholder: string,
    onChange: (picked: AgentModelValue) => void,
  ) => (
    <AgentModelField
      fill
      projectId={projectId}
      backends={backends}
      choice={choiceOf(handler)}
      allowDefault
      team={{ list: members, ...(handler?.kind === 'member' ? { value: handler.memberId } : {}) }}
      placeholder={placeholder}
      disabled={busy}
      onChange={onChange}
    />
  );

  return (
    <SettingsRow title={t`触发路由`}>
      <div className="flex w-80 max-w-full flex-col gap-2 max-md:w-full">
        {own.map((route) => (
          <div key={prefixKey(route.prefix)} className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 rounded-md bg-hover px-2 py-1 font-mono text-xs text-fg">{route.prefix}</span>
            {renderField(route.handler, t`默认 Agent`, (picked) => updateRoute(route.prefix, picked))}
            <Button
              type="button"
              size="icon-xs"
              variant="quiet"
              disabled={busy}
              aria-label={t`移除路由 ${route.prefix}`}
              onClick={() => removeRoute(route.prefix)}
            >
              <IconX />
            </Button>
          </div>
        ))}
        {fromBot.map((route) => (
          <div key={`bot:${prefixKey(route.prefix)}`} className="flex min-w-0 items-center gap-2 opacity-80">
            <span className="shrink-0 rounded-md bg-hover px-2 py-1 font-mono text-xs text-fg-3">{route.prefix}</span>
            {renderField(route.handler, t`默认 Agent`, (picked) => updateRoute(route.prefix, picked))}
          </div>
        ))}
        <div className="flex min-w-0 items-center gap-2">
          <Input
            className="w-24 shrink-0 font-mono"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            value={draftPrefix}
            placeholder="/dev"
            aria-label={t`触发前缀`}
            onChange={(event) => { setDraftPrefix(event.target.value); if (error) setError(''); }}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addRoute(); } }}
          />
          {renderField(draftHandler, t`选择执行者`, (picked) => { setDraftHandler(handlerFromPicked(picked, members, backends)); if (error) setError(''); })}
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={busy || !draftPrefix.trim() || !draftHandler}
            onClick={addRoute}
          >
            <Trans>添加</Trans>
          </Button>
        </div>
        {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      </div>
    </SettingsRow>
  );
}
