# example.speech-mock

A minimal `SpeechRecognizer` demonstrating `contributes.speechRecognizer` and
`Contributions.speechRecognizer` without downloading an ASR engine or model.

| | |
|---|---|
| Trust | In-process only (`requiresTrustedHost: true`) |
| Shows | `status()`, `open({ language, signal, onPartial })`, `append(pcm)`, `finish()` |

```sh
riffet plugin dev examples/plugins/speech-mock
# Remove the persistent link when finished:
riffet plugin unlink example.speech-mock
```

For a full offline recognizer powered by `sherpa-onnx`, see
[riffet-plugins / speech-local](https://github.com/riffable/riffet-plugins/tree/main/plugins/speech-local).
See `docs/VOICE.md` and `docs/PLUGINS.md`.
