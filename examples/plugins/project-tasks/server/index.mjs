// A minimal TaskProvider that exposes package.json scripts as project tasks (docs/TASKS.md).
//
// This plugin runs out of process under the sandbox: it reads only files inside the active project
// through the host's ProjectContext handle, and returns a TaskPlan for the host task service to
// confirm and execute.

const PROVIDER_ID = 'example.project-tasks/npm';
const MAX_PACKAGE_JSON_BYTES = 64 * 1024;
const ACTION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

async function readScripts(project) {
  const raw = await project.readText('package.json', MAX_PACKAGE_JSON_BYTES);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.scripts || typeof parsed.scripts !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed.scripts).filter(([name, command]) => ACTION_NAME.test(name) && typeof command === 'string' && command.trim()),
    );
  } catch {
    return {};
  }
}

export default {
  activate(host) {
    return {
      taskProviders: [{
        id: PROVIDER_ID,
        async detect(project) {
          return project.exists('package.json');
        },
        async actions(project) {
          const scripts = await readScripts(project);
          return Object.keys(scripts).map(name => ({
            id: name,
            title: { en: `npm run ${name}`, 'zh-Hans': `npm run ${name}` },
          }));
        },
        async plan(actionId, _params, project) {
          const scripts = await readScripts(project);
          if (!(actionId in scripts)) throw host.error('TASK_ACTION_NOT_FOUND', `No script named "${actionId}" in package.json`, 404);
          return {
            file: 'npm',
            args: ['run', actionId],
            lock: `npm:${actionId}`,
          };
        },
        diagnostics(logTail, context) {
          const items = [];
          for (const line of logTail.split('\n')) {
            const match = /^([^\s:]+\.[cm]?[jt]sx?):(\d+):(\d+)\s*-\s*(error|warning)\b[:\s]*(.+)$/i.exec(line.trim());
            if (!match) continue;
            const file = context.relativize(match[1]);
            if (!file) continue;
            items.push({
              severity: match[4].toLowerCase() === 'warning' ? 'warning' : 'error',
              file,
              line: Number(match[2]),
              column: Number(match[3]),
              message: match[5].trim(),
            });
          }
          return items;
        },
      }],
    };
  },
};
