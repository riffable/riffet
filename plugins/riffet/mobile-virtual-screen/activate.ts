// Activation for the mobile virtual screen plugin: the channel handler is stateless beyond one socket's
// timers, so activation only wires it to the host. Everything per-connection (poll loop, timers) is owned
// by `channel.ts` and torn down on the channel context's abort signal.

import type { ActivationScope, Contributions, PluginHost } from '@riffet/plugin-api';
import { virtualScreenChannel } from './channel.js';
import { CHANNEL_ID } from './protocol.js';

export async function activate(host: PluginHost, _scope: ActivationScope): Promise<Contributions> {
  return {
    channels: { [CHANNEL_ID]: virtualScreenChannel(host) },
  };
}
