import { describe, expect, it } from 'vitest';
import {
  parseTmuxVersion,
  tmuxExecutable,
  tmuxInstallCommand,
  tmuxPrerequisiteFrom,
} from './tmux-bin.js';

describe('tmux-bin', () => {
  it('prefers RIFFET_TMUX over bundled or PATH tmux', () => {
    expect(tmuxExecutable({ RIFFET_TMUX: '  /custom/bin/tmux  ' })).toBe('/custom/bin/tmux');
    expect(tmuxExecutable({})).toBe('tmux');
  });

  it('parses standard and next-* tmux -V strings', () => {
    expect(parseTmuxVersion('tmux 3.6b\n')).toBe('3.6b');
    expect(parseTmuxVersion('tmux next-3.7')).toBe('next-3.7');
    expect(parseTmuxVersion('tmux 3.0a')).toBe('3.0a');
    expect(parseTmuxVersion('')).toBeUndefined();
  });

  it('derives platform and Linux distro install commands', () => {
    expect(tmuxInstallCommand('darwin')).toBe('brew install tmux');
    expect(tmuxInstallCommand('linux', 'ID=ubuntu\nID_LIKE=debian\n')).toBe('sudo apt install tmux');
    expect(tmuxInstallCommand('linux', 'ID=fedora\n')).toBe('sudo dnf install tmux');
    expect(tmuxInstallCommand('linux', 'ID=arch\n')).toBe('sudo pacman -S tmux');
    expect(tmuxInstallCommand('linux', 'ID=alpine\n')).toBe('sudo apk add tmux');
    expect(tmuxInstallCommand('linux', 'ID=opensuse-tumbleweed\n')).toBe('sudo zypper install tmux');
  });

  it('maps MachineTmuxInfo into a structured RuntimePrerequisite only when missing or too old', () => {
    expect(tmuxPrerequisiteFrom({ status: 'ok', version: '3.6b', minVersion: '3.2' })).toBeUndefined();
    expect(tmuxPrerequisiteFrom({
      status: 'missing',
      minVersion: '3.2',
      installCommand: 'brew install tmux',
    })).toEqual({
      kind: 'tmux',
      status: 'missing',
      minVersion: '3.2',
      installCommand: 'brew install tmux',
    });
    expect(tmuxPrerequisiteFrom({
      status: 'too_old',
      version: '3.0a',
      minVersion: '3.2',
      installCommand: 'sudo apt install tmux',
    })).toEqual({
      kind: 'tmux',
      status: 'too_old',
      version: '3.0a',
      minVersion: '3.2',
      installCommand: 'sudo apt install tmux',
    });
  });
});
