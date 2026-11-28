# 工具箱小工具 / Toolbox tools

## 格式 / Format

```
tools/<id>/
├─ tool.json     必需 / required
├─ index.html    必需，入口 / required, the entry page
└─ …             可选：css、js、图片、字体、音频 / optional assets
```

`tool.json`:

```json
{
  "schema": "dsh-mobile.tool/1",
  "id": "my-tool",
  "name": "显示名 Shown name",
  "version": "1.0.0",
  "description": "One line, up to 200 characters.",
  "author": "your-github-name",
  "license": "MIT"
}
```

| 规则 / Rule | |
|---|---|
| `id` | 小写字母、数字、`-`，1–40 个字符，不能以 `builtin-` 开头；文件夹名要和 `id` 一致 / lowercase letters, digits and `-`, up to 40, not starting with `builtin-`; the folder is named after it |
| `name` | 最多 40 个字符 / up to 40 characters |
| `author`, `license` | 本仓库必填；`license` 用 SPDX 写法，如 `MIT`、`Apache-2.0`、`CC-BY-4.0` / required here; an SPDX id |
| 大小 / Size | 全部文件合计 ≤ 5 MB、≤ 200 个 / at most 5 MB and 200 files |
| 文件类型 / File types | html htm css js mjs json txt md csv svg png jpg jpeg gif webp ico avif woff woff2 ttf otf mp3 wav ogg m4a mp4 webm |
| 路径 / Paths | 只用字母、数字、`.` `-` `_` `/`；不能有隐藏文件 / letters, digits, `.` `-` `_` `/`; no hidden files |

## 运行环境 / What a tool can do

- 手机把整个工具拼成一个页面，在沙盒 WebView 里打开 / The phone builds one page from the tool and opens it in a sandboxed WebView.
- **不能联网**：fetch、XHR、WebSocket、外部图片 / 字体 / 脚本都会被拦下；所有资源都要放在工具文件夹里 / **No network**: everything must be inside the folder.
- 不能跳转到别的页面、开新窗口或用 iframe / No navigation, new windows or frames.
- `localStorage` 可用，数据只存在这台手机上 / `localStorage` works and stays on the phone.
- 界面会在亮色和暗色下显示，建议用 `prefers-color-scheme` 适配；参考 [`calculator`](calculator/) / Support light and dark with `prefers-color-scheme`.

## 本地检查 / Check locally

```bash
node scripts/check-tools.mjs --write
```

它用插件自己的校验规则检查每个工具，并更新 `tools/index.json`。提交 PR 前请运行；CI 也会跑一遍。
It checks every tool with the plugin's own rules and rewrites `tools/index.json`. Run it before opening a PR; CI runs it too.
