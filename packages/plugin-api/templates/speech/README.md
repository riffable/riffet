# Speech provider example

This isolated plugin checks the speech playback pipeline with a 60 ms test tone for each nonempty segment. It counts input characters and checks for non-whitespace text. It never stores or sends the text. The tone is generated locally and does not speak the text.

Enable the built-in Speech Output plugin, then create and install a provider from the template.

```sh
riffet plugin init my-voice --template speech
riffet plugin pack my-voice --out my-voice.tgz
riffet plugin install my-voice.tgz
```

Enable **Speech provider example**, choose **Speech example · Test tone** as the speech voice, and play a short reply. The voice is marked external because the speech provider service accepts only external providers from isolated plugins. This example needs no capability grants and makes no network requests.

Remove the example with `riffet plugin uninstall local.my-voice`.

See the [plugin guide](../../../../docs/PLUGINS.md) and [Chinese guide](../../../../docs/PLUGINS.zh-CN.md).
