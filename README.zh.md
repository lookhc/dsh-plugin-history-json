# @lookhc/dsh-history-json

[English](README.md) | 中文

按会话、按需记录的 DeepSeek 请求/响应 JSON 历史记录器。每次模型调用都会被截获，把完整请求和重组后的应答写成 JSON，保存到会话工作目录下的 `his_<会话id>/` 文件夹。新会话默认**关闭**，用 `/history-log` 命令开启/关闭，开启状态按工作目录持久化。

## 安装

本插件是一个 `dsh.bundle` 包，通过 `dsh plugin add` 安装。**尚未发布到 npm**，请用 git 或本地路径安装：

> **注意（git 安装时）：** pnpm ≥ 10 默认阻止 `prepare` 构建脚本，`dsh plugin add git+...` 可能会卡在构建一步；需按 pnpm 提示的 key，在 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 里放行该包。

```sh
# 从 git 安装（仓库已公开，直接执行即可）
dsh plugin add git+https://github.com/lookhc/dsh-plugin-history-json.git
# 或从本地路径安装
dsh plugin add ./dsh-plugin-history-json
```

> 装好后，改 profile 的 `cordis.patch.yml` 中该条目的 `disabled`，可**无感启停插件（无需重启 dsh）**——DSH 的 config 热更新链会监听此文件。首次安装后需重启一次让插件挂载。

也可手动在 `cordis.patch.yml` 中挂载：

```yaml
- id: history-json
  name: '@lookhc/dsh-history-json'
```

## 输出结构

```
<工作目录>/
├── his_<会话id>/
│   ├── 000001_req.json   # 第一次请求（完整请求）
│   ├── 000001_ans.json   # 第一次应答（重组后的 blocks + usage + finish）
│   ├── 000002_req.json
│   ├── 000002_ans.json
│   └── ...
└── .dsh-history-log.json  # 各会话的开关状态
```

- `序号` 在会话内单调递增、6 位补零，按字典序即按时间排序。
- `_req.json`：harness 层完整请求（`provider` / `model` / `system` / `tools` / `temperature` / `maxTokens` / `messages` …），即 DeepSeek 适配器序列化到 `/chat/completions` 的原始输入。
- `_ans.json`：重组后的应答（`blocks` 文本/思考/工具调用、`usage` 用量、`finish` 结束原因；适配器提供时含 `replayState` 原始 JSON）。

## 开关

| 命令 | 作用 |
|---|---|
| `/history-log on` | 开启当前会话的记录 |
| `/history-log off` | 关闭当前会话的记录 |
| `/history-log status` | 显示当前状态与输出目录 |

- 新会话默认**关闭**。
- 开关状态写入 `<工作目录>/.dsh-history-log.json`，重启后自动恢复（"保存会话开启状态"）。

## 配置

```yaml
- id: history-json
  name: '@lookhc/dsh-history-json'
  config:
    defaultEnabled: false   # 新会话的默认值，缺省为 false
```

## 构建

```sh
pnpm install
pnpm build      # tsc + tsdown，产出 lib/index.js 与 lib/invariant.js
pnpm test       # vitest
```

## 已知限制

- 只记录携带 `sessionId` 的模型调用（循环构建的会话请求都携带；极少数手工一次性调用可能没有）。
- 记录的是 harness 层请求而非 DeepSeek 线格式字节；应答按流重组，而非逐字 SSE 回放。
- 无检索/回放界面：历史仅落盘为 JSON 文件。
