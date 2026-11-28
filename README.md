# DSH Mobile

**DeepSeek Harness 的独立手机端工具** —— 在手机上给电脑里的 Agent 派活、看进度、收通知、审批操作。
**An independent mobile tool for DeepSeek Harness** — send work to the agent on your computer, watch progress, get notified and approve actions from your phone.

> DSH Mobile 是 DeepSeek Harness 的独立手机端工具，与 DeepSeek 没有隶属或背书关系。
> DSH Mobile is an independent mobile tool for DeepSeek Harness. It is not affiliated with or endorsed by DeepSeek.

官网 / Website: <https://dsh.claud.ing/> · 支持 / Support: <https://dsh.claud.ing/support/>

## 开始使用 / Get started

1. 手机安装 DSH Mobile：iPhone / iPad 在 App Store、Android 在 Google Play 搜索「DSH Mobile」，或从官网下载。
   Install the app: search "DSH Mobile" on the App Store or Google Play, or download it from the website.
2. 电脑上给 DeepSeek Harness 装插件，再启动 / On your computer, add the plugin to DeepSeek Harness and start it:

```bash
npx @deepseek-ai/dsh plugin --profile web add @dsh-mobile/mobile-remote
```

```bash
npx @deepseek-ai/dsh web --no-open
```

3. 用 App 扫电脑终端里「手机 App 连接信息」的二维码（或 DSH 设置 → 连接移动端设备）。
   Scan the QR code shown in the terminal ("手机 App 连接信息") or in DSH Settings → 连接移动端设备.

## 仓库里有什么 / What's here

| 目录 / Folder | 内容 / Contents | 许可证 / License |
|---|---|---|
| [`plugin/`](plugin/) | 电脑端插件源码，即 npm 包 [`@dsh-mobile/mobile-remote`](https://www.npmjs.com/package/@dsh-mobile/mobile-remote) / The computer-side plugin, published on npm | MIT |
| [`tools/`](tools/) | 手机「工具箱」的小工具（计算器、记账……），欢迎投稿 / Toolbox tools for the phone; contributions welcome | 每个工具的 `tool.json` 里写明，默认 MIT / Per tool, see its `tool.json` |
| [`scripts/`](scripts/) | 工具校验脚本 / The tool checker | MIT |

手机 App 本身不在这个仓库里。/ The phone app itself is not in this repository.

## 小工具 / Toolbox tools

工具箱里的小工具是普通网页：一个文件夹，里面有 `tool.json` 和 `index.html`。它在手机上的沙盒里运行，不能联网，也读不到 App 或电脑上的其他数据。
A tool is a plain web page: a folder with `tool.json` and `index.html`. It runs in a sandbox on the phone, with no network and no access to the app's or the computer's data.

**安装 / Install:** 把工具文件夹复制到电脑的 `~/.dsh/mobile-remote/toolbox/`（Windows：`%USERPROFILE%\.dsh\mobile-remote\toolbox\`），然后在 App 的工具箱里点「从电脑安装」。
Copy the tool's folder into `~/.dsh/mobile-remote/toolbox/` on the computer, then tap "Install from computer" in the app's Toolbox.

[`tools/index.json`](tools/index.json) 列出了所有工具 / lists every tool. 写一个自己的工具见 [`tools/README.md`](tools/README.md)。

## 参与 / Contributing

见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。
See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

## 名称与形象 / Name and artwork

代码按上表的许可证开放。「DSH Mobile」名称、图标、角色形象和商店素材不在任何开源许可证之内，保留所有权利；Fork 或衍生作品请换用自己的名称和图标。
The code is licensed as listed above. The "DSH Mobile" name, icons, character artwork and store materials are not covered by any of these licenses; all rights reserved. Forks and derived works must use their own name and icons.

Copyright (c) 2026 GamePlayer-1001
