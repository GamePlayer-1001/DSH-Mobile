# 参与贡献 / Contributing

## 投稿小工具 / Submitting a tool

1. Fork 本仓库，在 `tools/<id>/` 下放你的工具（格式见 [tools/README.md](tools/README.md)）。
   Fork the repository and add your tool under `tools/<id>/` (format in [tools/README.md](tools/README.md)).
2. 运行 `node scripts/check-tools.mjs --write`，把更新后的 `tools/index.json` 一起提交。
   Run `node scripts/check-tools.mjs --write` and commit the updated `tools/index.json`.
3. 发起 Pull Request，说明工具做什么，最好附一张手机截图。
   Open a pull request saying what the tool does, ideally with a phone screenshot.

每个工具都由维护者人工审核后才合并。不收：收集个人信息、仿冒其他应用或品牌、含广告或混淆代码的工具。
Every tool is reviewed by a maintainer before it is merged. Tools that collect personal data, imitate other apps or brands, or carry ads or obfuscated code are not accepted.

**授权 / Licensing:** 你的工具以它 `tool.json` 里 `license` 写明的许可证发布，版权归你。提交 PR 即表示你有权这样授权，且同意本仓库按该许可证分发它。
Your tool is published under the license named in its `tool.json`, and you keep the copyright. By opening a pull request you confirm you have the right to license it that way and agree to its distribution here under that license.

## 插件 / The plugin

`plugin/` 是 npm 包 `@dsh-mobile/mobile-remote` 的源码镜像，开发在别处进行，这里的修改不会直接发布。插件的问题和建议欢迎提 Issue；代码修改可以提 PR，维护者会把它移到开发仓库。
`plugin/` mirrors the source of the npm package; development happens elsewhere, so changes here are not published directly. Issues and suggestions are welcome; for code changes, open a PR and a maintainer will carry it over.

提交到 `plugin/` 的代码以 MIT 许可证授权。/ Code contributed to `plugin/` is licensed under MIT.

## 讨论 / Discussion

使用问题、想法、作品展示请到 Discussions；Bug 请提 Issue。
Questions, ideas and showcases go to Discussions; bugs go to Issues.
