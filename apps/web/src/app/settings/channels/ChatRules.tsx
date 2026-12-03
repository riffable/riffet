import { useLingui } from '@lingui/react/macro';
import type { ChannelAccountInfo, ChannelChat } from '@contracts';
import { Button } from '@/components/ui/button';
import { IconArrowLeft, IconMessagesSquare, IconUser } from '@/components/icons';
import { api } from '@/lib/api';
import { SettingsGroup } from '../SettingsLayout';
import { RulesFields } from './RulesFields';
import { botName } from './shared';

/** One chat's rules: what it overrides, with the rest following the bot. */
export function ChatRules({ account, chat, busy, run, onBack }: {
  account: ChannelAccountInfo;
  chat: ChannelChat;
  busy: boolean;
  run: (action: () => Promise<unknown>, fallback: string) => Promise<void>;
  onBack: () => void;
}) {
  const { t } = useLingui();
  const Icon = chat.chatType === 'group' ? IconMessagesSquare : IconUser;
  return <div className="flex flex-col gap-6">
    <div className="flex flex-col gap-3">
      <Button size="sm" variant="quiet" className="-ml-2 self-start" onClick={onBack}><IconArrowLeft />{botName(account)}</Button>
      <h2 className="flex min-w-0 items-center gap-2 text-xl font-semibold text-fg">
        <Icon className="size-5 shrink-0 text-fg-3" />
        <span className="truncate">{chat.name || chat.chatId}</span>
      </h2>
    </div>
    <SettingsGroup>
      <RulesFields
        rules={chat.rules}
        inherited={account.rules}
        chatType={chat.chatType}
        busy={busy}
        onPatch={(rules) => void run(() => api.updateChannelChat(chat.key, { rules }), t`无法保存`)}
      />
    </SettingsGroup>
  </div>;
}
