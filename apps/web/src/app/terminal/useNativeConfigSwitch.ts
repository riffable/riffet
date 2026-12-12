import { useCallback, useEffect, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { NativeStatus, Session } from '@contracts';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/utils';

/**
 * The permission, mode and model switches a native conversation applies by relaunching its CLI, and
 * the quiet window around that relaunch: while it lasts, the CLI's restart is not a turn starting.
 */
export function useNativeConfigSwitch({ session, reportedApproval, defaultApproval, nativeRunInProgress, sending, interaction, phase, onSessionChanged, onError }: {
  session: Session;
  reportedApproval: string | undefined;
  defaultApproval: string | undefined;
  nativeRunInProgress: boolean;
  sending: boolean;
  interaction: NativeStatus['interaction'];
  phase: NativeStatus['phase'];
  onSessionChanged: (session: Session) => void;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const [pickedApproval, setPickedApproval] = useState<string>();
  const [pickedMode, setPickedMode] = useState<string>();
  const [switchingConfig, setSwitchingConfig] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const [configRelaunching, setConfigRelaunching] = useState(false);
  const [configSwitchSeq, setConfigSwitchSeq] = useState(0);
  const prevConfig = useRef({ id: session.id, pending: session.configPending, revision: session.configRevision });
  // The session record holds both user picks and modes adopted from the CLI's own footer/hooks;
  // during a restart or deferred switch `native.status.approval` still carries the pre-switch pane.
  const savedApproval = pickedApproval ?? session.approval;
  const settled = !switchingConfig && !configRelaunching && !session.configPending && phase !== 'starting' && phase !== 'offline';
  const approval = (settled ? reportedApproval : undefined) ?? savedApproval ?? defaultApproval ?? '';
  const requestedApproval = settled && reportedApproval && reportedApproval !== savedApproval ? savedApproval : undefined;
  useEffect(() => { setPickedApproval(undefined); }, [session.id, session.approval]);
  const mode = pickedMode ?? session.mode;
  useEffect(() => { setPickedMode(undefined); }, [session.id, session.mode]);
  useEffect(() => {
    const previous = prevConfig.current;
    prevConfig.current = { id: session.id, pending: session.configPending, revision: session.configRevision };
    if (previous.id !== session.id || previous.pending && !session.configPending && previous.revision !== session.configRevision) {
      setConfigRelaunching(false);
    } else if (previous.pending && !session.configPending && !nativeRunInProgress && !sending) {
      setConfigRelaunching(true);
      setConfigSwitchSeq((seq) => seq + 1);
    }
  }, [session.id, session.configPending, session.configRevision, nativeRunInProgress, sending]);
  useEffect(() => {
    if (!configRelaunching) return;
    if (nativeRunInProgress || sending || Boolean(interaction)) {
      setConfigRelaunching(false);
      return;
    }
    if (switchingConfig || switchingModel || session.configPending) return;
    const delayMs = phase === 'idle' ? 2_500 : 15_000;
    const timer = window.setTimeout(() => {
      setConfigRelaunching(false);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [configRelaunching, configSwitchSeq, nativeRunInProgress, sending, interaction, switchingConfig, switchingModel, session.configPending, phase]);
  const changeApproval = useCallback((next: string) => {
    setPickedApproval(next);
    setSwitchingConfig(true);
    setConfigRelaunching(true);
    setConfigSwitchSeq((seq) => seq + 1);
    void api.nativeSetApproval(session.id, next)
      .then(onSessionChanged)
      .catch((error) => { setPickedApproval(undefined); setConfigRelaunching(false); onError(errorMessage(error, t`无法切换权限模式`)); })
      .finally(() => { setSwitchingConfig(false); });
  }, [session.id, onSessionChanged, onError, t]);
  // Like the approval, a mode lands through a relaunch of the CLI at its next idle moment.
  const changeMode = useCallback((next: string) => {
    setPickedMode(next);
    setSwitchingConfig(true);
    setConfigRelaunching(true);
    setConfigSwitchSeq((seq) => seq + 1);
    return api.nativeSetMode(session.id, next)
      .then((updated) => { onSessionChanged(updated); return updated; })
      .catch((error) => { setPickedMode(undefined); setConfigRelaunching(false); onError(errorMessage(error, t`无法切换工作模式`)); })
      .finally(() => { setSwitchingConfig(false); });
  }, [session.id, onSessionChanged, onError, t]);
  const handleSwitchingModel = useCallback((next: boolean) => {
    setSwitchingModel(next);
    if (next) {
      setConfigRelaunching(true);
      setConfigSwitchSeq((seq) => seq + 1);
    }
  }, []);
  return { approval, requestedApproval, mode, switchingConfig, switchingModel, configRelaunching, changeApproval, changeMode, handleSwitchingModel };
}
