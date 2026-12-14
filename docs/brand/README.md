# Riffet 品牌资源

读音：Riffet，读 RIFF-it（/ˈrɪfɪt/），中文读「里菲特」。

## 文件

| 文件 | 内容 |
| --- | --- |
| `mark.svg` / `mark-dark.svg` | 标志：实心侧面马头，白眼（镂空），三齿圆角鬃毛画在马头后面 |
| `wordmark.svg` / `wordmark-dark.svg` | 字标：大写 R（腿从碗底中段斜出）、带点的 i、两个各有横笔的 f、e、带钩的 t |
| `lockup.svg` / `lockup-dark.svg` | 横版组合：马在左，字标在右 |
| `avatar.svg/png` / `avatar-dark.svg/png` | 头像：1024 满铺方形，马在中心，圆形裁切后不缺角 |
| `preview.html` | 各尺寸、浅深两套与各端图标的对照 |

深色文件给深色背景用。眼睛是镂空，露出背景色。

## 颜色

- 墨 `#15171A`：浅色背景上的马头与字标
- 纸 `#F4F2EE`：深色背景上的马头与字标
- 鬃毛蓝 `#3867F0`：浅色背景上的鬃毛；深色图标底上用各端的强调色（默认 `#5B8CFF`）

## 应用图标

「设置 → 图标」里有白底黑马、黑底白马两组，每组 12 款。白底用纯白和纯黑，蓝色鬃毛用 `#3867F0`。每组的最后一款鬃毛与马头同色系。四端默认用白底黑马、蓝色鬃毛（`light-blue`）。旧版默认图标可在黑底组选择（`blue`）。

- Web 改浏览器标签页图标，包括运行、等待和未读角标。外观插件的标志优先。PWA 安装图标和分享页的静态图标使用白底版，官网单独使用 `site/favicon.svg`。
- Mac：L，运行时替换 Dock 图标，退出后显示应用包的默认图标。
- iOS 采用备用图标。白底版在普通和深色外观下都保留白底，系统着色模式由系统配色。
- Android 切换桌面启动入口，系统主题图标沿用共用的单色图层。
- 应用内的马头标志沿用界面前景色和强调色。README 用横版组合，飞书接入用 `avatar.png`。

### 多服务器

应用图标是 C 类本机偏好。Web 按浏览器来源保存，原生客户端按设备保存，切换互联服务器不改选择。图标随客户端分发，离线可用。没有服务端对象、路由、请求、扩展点、工具、入口缓存、提醒或协议变更，不涉及对端权限。

## 组合规则

字标在垂直方向上以马头外框居中；字标缩放为马的 0.6125 倍，与马的间距为 27.25 个单位（马在 24 单位网格上）。

## 最小尺寸

标志不小于 16 px；组合中字标高度不小于 12 px，再小只用标志。

## 生成

`pnpm gen:brand` 由 `scripts/gen-brand.ts` 生成本目录的 SVG 和 PNG、Web 图标、macOS、iOS 和 Android 图标资源。几何路径变动时同步各端的 `brand-geometry.ts`、`RiffetIcons` 和 `BrandMark`。

应用图标配色表在 [app-icon-colors.ts](../../apps/web/src/lib/app-icon-colors.ts)，生成脚本和 Web 共用。黑底版保留原 ID，白底版用 `light-<颜色>`。新增选项时同步 Apple 的 `AppIconVariant.swift`、iOS 的 `project.yml`、Android 的 `AppIcon` 枚举和 `AndroidManifest.xml`，以及各端的颜色名称。Android 资源名用下划线替换 ID 中的连字符。
