# todo-board（示例插件）

一个带界面的应用 + 它自己的 Pal，验收和当样板用。

- `plugin.json` / `mcp.json`：Agent Plugins 标准的两个文件。
- `agents/planner.md`：这个应用自己的 Pal（开头写名字和简介，正文是人设）。
- `server.mjs`：不在这个目录里——验收脚本安装时把 `tests/fixtures/mcp-app-demo-server.mjs` 拷成它，
  并把仓库的 `node_modules` 链进来（真的插件自己带依赖）。

真机验收：`node scripts/diagnostics/ux-audit/run.mjs apps`。
