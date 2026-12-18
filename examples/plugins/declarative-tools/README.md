# Declarative tools

One manifest generates native list, form, and detail views on Web and macOS. All three views reuse
the same parameter-validated command and load no custom Web code. The plugin declares activation on
first view or command use.

```sh
riffet plugin pack examples/plugins/declarative-tools --out /tmp/declarative-tools.zip
riffet plugin install /tmp/declarative-tools.zip
```

After opening a project, open any of the views from the plugin details page. Inputs are re-validated
on the server against `contributes.commands[].params`; `requires` only declares the renderer the
client needs and grants no execution capability.
