import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cursorCommand, resolveCursorLaunchProfile, runCursor } from './cli-driver.js';

const directories:string[]=[];
afterEach(()=>{for(const dir of directories.splice(0))rmSync(dir,{recursive:true,force:true});});
function temporary():string {
  const dir=mkdtempSync(join(tmpdir(),'riffet-relay-'));
  directories.push(dir);
  return dir;
}
const relayKey='br-'+ 'a'.repeat(32);
const endpoint='http://localhost:48080';

describe('Cursor Byte Relay transport',()=>{
  it('uses one gateway address for API and agent and prepares HTTP/1 without saving the key',()=>{
    const configDir=temporary();
    const profile=resolveCursorLaunchProfile({executable:process.execPath,configDir,apiEndpoint:endpoint},undefined,relayKey);
    const command=cursorCommand(profile,['--list-models']);
    expect(command.args).toEqual(['--endpoint',endpoint,'--agent-endpoint',endpoint,'--list-models']);
    expect(command.env.CURSOR_API_KEY).toBe(relayKey);
    expect(command.env.AGENT_CLI_CREDENTIAL_STORE).toBe('memory');
    const content=readFileSync(join(configDir,'cli-config.json'),'utf8');
    expect(JSON.parse(content)).toEqual({network:{useHttp1ForAgent:true}});
    expect(content).not.toContain(relayKey);
    expect(statSync(join(configDir,'cli-config.json')).mode&0o777).toBe(0o600);
  });

  it('preserves unrelated CLI settings and does not rewrite already prepared settings',()=>{
    const configDir=temporary(),path=join(configDir,'cli-config.json');
    writeFileSync(path,JSON.stringify({model:'alpha',permissions:{allow:['Read']},network:{custom:'keep',useHttp1ForAgent:false}}));
    const profile=resolveCursorLaunchProfile({executable:process.execPath,configDir,apiEndpoint:endpoint},undefined,relayKey);
    cursorCommand(profile,[]);
    expect(JSON.parse(readFileSync(path,'utf8'))).toEqual({model:'alpha',permissions:{allow:['Read']},network:{custom:'keep',useHttp1ForAgent:true}});
    const modified=statSync(path).mtimeMs;
    cursorCommand(profile,[]);
    expect(statSync(path).mtimeMs).toBe(modified);
  });

  it('uses the relay address even with a stale agent endpoint and supports an environment key',()=>{
    const configDir=temporary();
    const profile=resolveCursorLaunchProfile({executable:process.execPath,configDir,apiEndpoint:endpoint,agentEndpoint:'http://localhost:48081'});
    expect(cursorCommand(profile,[],{CURSOR_API_KEY:relayKey}).args).toEqual(['--endpoint',endpoint,'--agent-endpoint',endpoint]);
  });

  it('leaves other gateway settings and commands without credentials untouched',()=>{
    const configDir=temporary(),path=join(configDir,'cli-config.json');
    writeFileSync(path,'{"network":{"useHttp1ForAgent":false}}\n');
    const profile=resolveCursorLaunchProfile({executable:process.execPath,configDir,apiEndpoint:endpoint},undefined,'other-provider-key');
    expect(cursorCommand(profile,[]).args).toEqual(['--endpoint',endpoint]);
    const relay=resolveCursorLaunchProfile({executable:process.execPath,configDir,apiEndpoint:endpoint},undefined,relayKey);
    expect(cursorCommand(relay,[],{}, {includeApiKey:false}).env.CURSOR_API_KEY).toBeUndefined();
    expect(readFileSync(path,'utf8')).toBe('{"network":{"useHttp1ForAgent":false}}\n');
  });

  it('reports malformed CLI settings without overwriting them',()=>{
    const configDir=temporary(),path=join(configDir,'cli-config.json');
    writeFileSync(path,'{invalid-json');
    const profile=resolveCursorLaunchProfile({executable:process.execPath,configDir,apiEndpoint:endpoint},undefined,relayKey);
    expect(()=>cursorCommand(profile,[])).toThrow('Cannot prepare Byte Relay transport');
    expect(readFileSync(path,'utf8')).toBe('{invalid-json');
  });

  it('prepares the same configuration directory that the frozen relay profile launches with',()=>{
    const configDir=temporary(),differentDir=temporary();
    const profile=resolveCursorLaunchProfile({executable:process.execPath,configDir,apiEndpoint:endpoint},undefined,relayKey);
    const command=cursorCommand(profile,[],{CURSOR_CONFIG_DIR:differentDir});
    expect(command.env.CURSOR_CONFIG_DIR).toBe(configDir);
    expect(JSON.parse(readFileSync(join(command.env.CURSOR_CONFIG_DIR!,'cli-config.json'),'utf8')).network.useHttp1ForAgent).toBe(true);
  });

  it.skipIf(process.platform==='win32')('preserves a managed configuration symlink and updates its target',()=>{
    const configDir=temporary(),targetDir=temporary();
    const path=join(configDir,'cli-config.json'),target=join(targetDir,'managed-config.json');
    writeFileSync(target,JSON.stringify({model:'alpha',network:{useHttp1ForAgent:false}}),{mode:0o600});
    symlinkSync(target,path);
    const profile=resolveCursorLaunchProfile({executable:process.execPath,configDir,apiEndpoint:endpoint},undefined,relayKey);
    cursorCommand(profile,[]);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target,'utf8'))).toEqual({model:'alpha',network:{useHttp1ForAgent:true}});
  });
});

it.skipIf(!existsSync('/bin/zsh'))('loads the shell launcher in the owner home and runs it in the discussion home', async () => {
  const shellConfig = temporary(), discussionHome = temporary();
  writeFileSync(join(shellConfig, '.zshrc'), [
    'RIFFET_TEST_STARTUP_HOME="$HOME"',
    'riffet_test_launcher() { print -r -- "$RIFFET_TEST_STARTUP_HOME" "$HOME" "$1"; }',
  ].join('\n'));
  vi.stubEnv('SHELL', '/bin/zsh');
  try {
    const profile = resolveCursorLaunchProfile({ executable: 'shell:riffet_test_launcher', configDir: discussionHome });
    const result = await runCursor(profile, ['selected-model'], {
      cwd: discussionHome, isolatedHome: discussionHome, env: { ZDOTDIR: shellConfig },
    });
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe([process.env.HOME, discussionHome, 'selected-model'].join(' '));
  } finally {
    vi.unstubAllEnvs();
  }
});

it.skipIf(process.platform==='win32')('launches the Cursor CLI left beside Grok Build when cursor-agent runs Grok Build', () => {
  const home=temporary();
  const executable=(path:string)=>{mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,'#!/bin/sh\n',{mode:0o755});return path;};
  const grok=executable(join(home,'.grok/downloads/agent-host-2.0.15-macos-aarch64'));
  mkdirSync(join(home,'.local/bin'),{recursive:true});
  symlinkSync(grok,join(home,'.local/bin/cursor-agent'));
  executable(join(home,'.local/share/cursor-agent/versions/2026.11.22-e9042b2/cursor-agent'));
  const newest=executable(join(home,'.local/share/cursor-agent/versions/2026.12.02-5c6ebdc/cursor-agent'));
  vi.stubEnv('HOME',home);
  vi.stubEnv('PATH',join(home,'.local/bin'));
  try {
    const profile=resolveCursorLaunchProfile({executable:'cursor-agent',configDir:join(home,'.cursor')});
    const spec=cursorCommand(profile,['--resume','chat-1']);
    expect(spec.command).toBe(newest);
    // The Cursor CLI would otherwise update itself into Grok Build.
    expect(spec.args).toEqual(['--disable-auto-update','--resume','chat-1']);
    rmSync(join(home,'.local/share/cursor-agent'),{recursive:true});
    expect(()=>cursorCommand(profile,[])).toThrow(expect.objectContaining({code:'CURSOR_CLI_REPLACED'}));
  } finally {
    vi.unstubAllEnvs();
  }
});
