# example.share-local

A minimal `SharePublisher` that copies published conversation share packages into a local directory.
It demonstrates `contributes.sharePublisher` and `Contributions.sharePublisher` without external
storage dependencies.

| | |
|---|---|
| Trust | In-process only (`requiresTrustedHost: true`) |
| Settings | Output directory (`directory`, absolute path), optional Public base URL (`publicBaseUrl`) |
| Shows | `capability`, `deploy`, `find`, `remove`, `verify`, `publicUrl` |

```sh
riffet plugin dev examples/plugins/share-local
# Remove the persistent link when finished:
riffet plugin unlink example.share-local
```

See `docs/SHARES.md` and `docs/PLUGINS.md`.
