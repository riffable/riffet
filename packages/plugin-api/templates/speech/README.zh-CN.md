# 语音提供方示例

这个隔离插件用于检查朗读链路。每段非空文本播放一声 60 毫秒的测试音。插件只检查文本长度和是否有非空白字符，不存储、不发送文本。测试音在本机生成，不朗读文字。

先启用内置的语音朗读插件，再创建并打包语音提供方。

```sh
riffet plugin init my-voice --template speech
riffet plugin pack my-voice --out my-voice.tgz
riffet plugin install my-voice.tgz
```

启用「语音提供方示例」，将朗读音色选为「Speech example · Test tone」，播放一条简短回复。语音服务只接受隔离插件注册为外部提供方，因此这个音色会显示为外部音色。示例无需额外授权，也不发起网络请求。

用 `riffet plugin uninstall local.my-voice` 卸载示例。

参见[中文插件指南](../../../../docs/PLUGINS.zh-CN.md)与[英文插件指南](../../../../docs/PLUGINS.md)。
