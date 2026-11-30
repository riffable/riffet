# example.project-tasks

A minimal `TaskProvider` that detects `package.json` and exposes its `scripts` as Riffet project
tasks. It runs out of process under the plugin sandbox.

| | |
|---|---|
| Capabilities | `projects.read` (reads `package.json`), `tasks.run` (declares a task provider) |
| Shows | `contributes.tasks`, `taskProviders` (`detect`, `actions`, `plan`, `diagnostics`) |

```sh
riffet plugin pack examples/plugins/project-tasks --out /tmp/project-tasks.tgz
riffet plugin install /tmp/project-tasks.tgz --yes
```

See `docs/TASKS.md` and `docs/PLUGINS.md`.
