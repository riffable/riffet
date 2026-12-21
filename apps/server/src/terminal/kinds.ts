import { isAgentTerminalKind, type TerminalInfo } from '../../../../packages/contracts/src/index.js';

/**
 * Whether a terminal is the CLI of an Agent's conversation, as opposed to a shell or a login. The
 * legacy `cursor` spelling is part of the wire/stored kind union and is recognised by the contract
 * helper; nothing else reads either value.
 */
export function isAgentTerminal(terminal: Pick<TerminalInfo, 'kind'>): boolean {
  return isAgentTerminalKind(terminal.kind);
}
