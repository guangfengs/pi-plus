# pi Web 工作台（v2 · 自研）

零依赖的 pi coding agent 浏览器工作台：后端用 `pi --mode rpc` 多进程驱动 pi（每个线程一个子进程），前端为原生 HTML/CSS/JS（ES Module），不依赖任何 npm 包。

## 启动

```bash
cd web
node server.mjs                 # 或 npm start
```

默认监听 `http://127.0.0.1:30142`，默认项目为 `web/` 的上一级（`pi-plus`）。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `30142` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址（默认仅本机可访问） |
| `PI_CWD` | `web/..` | 默认项目目录 |
| `PI_BIN` | `pi` | pi 可执行文件 |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | pi 配置/凭据/会话目录 |
| `PI_WEB_MAX_WORKERS` | `8` | 同时存活的 pi 线程上限（LRU 淘汰空闲线程） |
| `PI_WEB_DATA_DIR` | `web/data` | 运行数据目录（测试隔离或多实例并行时可指向独立临时目录） |

运行数据默认保存在 `web/data/`（可用 `PI_WEB_DATA_DIR` 覆盖）：`settings.json`（审批模式）、`projects.json`（项目列表）、`worktrees.json`、`audit.jsonl`（审批审计）、`exports/`（导出的 HTML）。资料库数据默认在 `~/.pi-plus/libraries`（可用 `PI_LIBRARY_DATA_DIR` 覆盖）。

## 功能

### P1 安全可控
- **审批模式**：顶栏切换「只读 / 询问 / 完全访问」**默认对当前项目生效**（写入 `settings.json` 的 `projectSettings[projectId]`），未单独设置的项目跟随全局默认（不带 `projectId` 调 `POST /api/settings` 可改全局默认，`projectSettings` 清空方式见接口表）；worker 通过环境变量 `PI_WEB_PROJECT_ID` 读取本项目的生效值：
  - 只读：仅放行只读工具（`read/grep/find/ls`）与严格筛选的只读白名单 bash 命令，拦截 write/edit、bash 非白名单命令，以及其他所有工具（如 powershell、MCP、扩展自定义工具）；
  - 询问：收窄后的只读白名单 bash 直接放行（禁止引号外管道/重定向/命令替换/组合符，剔除 `curl/sed/awk/find -delete/find -exec/sort -o/rg --pre` 等可写或可执行参数）；危险 bash 弹窗选择「允许一次 / 本会话允许所有 bash / 拒绝」；非只读白名单工具（MCP、powershell 等）默认弹窗询问；`read/grep/find/ls` 直接放行。项目目录内写入放行，但**目录外、`.pi/`、`.git/`（hooks/配置）写入一律弹窗确认**；路径判断与 pi 一致地解析 `~`、`file://` 和真实路径（含软链接）；审批弹窗 10 分钟未响应或取消默认按拒绝处理；
  - 完全访问：不拦截（`tool_call` 工具调用）。底部集成终端走 pi RPC `bash`（`user_bash`）不经 `tool_call`，但在 `readonly`（含项目级只读覆盖）下服务端同样拦截非只读命令并写审计（见「安全说明」）。
- **复述确认（实验开关）**：「更多」菜单切换，**按当前项目生效**（默认关；持久化在 `settings.json` 的 `projectSettings` 或全局默认）。开启后：普通会话先把口语指令交给无工具独立子进程生成大白话复述（`/api/thread/restate` 同时签发绑定 `threadId + 原话哈希` 的一次性 `restateToken`），输入框上方显示确认卡片，可点「对，执行」「不对，改一下」或「取消」（加载中也可取消并中止子进程）；只有携带有效未消费 `restateToken` 的 `/api/thread/prompt` 才会放行（未确认、原话被改、token 重放、仅带 `restateConfirmed: true` 均返回 409 `RESTATE_REQUIRED`，斜杠命令除外）。资料库问答在 `prepare` 之后、`ask` 之前经 `/api/library/restate` 生成复述弹窗并签发 `library` 作用域 token，`ask` 服务端验签消费后才发送（前端收到 `RESTATE_REQUIRED` 会自动转入复述门禁），`prepare` 仍不调用模型。
- **实验事件日志**：服务端自动把复述生成结果（原话、复述原文、模型、耗时）、复述确认放行、设置切换以及前端上报的 `restate_edit` / `restate_cancel` 事件追加到 `web/data/experiment-log.jsonl`（随 `PI_WEB_DATA_DIR` 隔离），可用同一线程相邻的 `*_restate_generated` 与 `*_restate_confirmed` 时间戳差直接计算「复述→确认」耗时。可通过 `POST /api/experiment/event` 记录白名单事件（`restate_edit/restate_cancel/restate_abandon/task_start/task_end/subjective_score`）。
- **按需查资料**：连接和查找只在本机进行。选用笔记后，在发送前核对片段、模型和服务商。只引用一次，每次重新确认。仅独立资料问答正在启动或运行时限制普通任务并发。
- **Plan 模式**：顶栏 Plan 按钮或 `/plan on|off` 命令切换；Plan 模式下只读探索（与只读模式同等的工具/命令白名单），提示词引导使用 `update_plan` 工具登记步骤；计划面板展示步骤进度，点击「批准并执行」退出 Plan 并继续执行。扩展 reload 不会关闭 Plan，切换/新建/fork 会话会重置。
- **待办/计划面板**：由 `update_plan` 工具调用自动推导展示。

### P2 工作台
- **设置**：侧栏底部、更多菜单或 ⌘/Ctrl + 逗号打开。模型页区分当前会话与新会话偏好，读取 pi 配置中的默认服务商与模型标识。国内模型说明折叠展示，来自本机 pi 1.12.0 及厂商文档，不会修改已有账号。
- **项目管理**：从侧栏进入独立页面，可搜索、置顶、改显示名、连接目录并切换。打开的项目先关闭全部会话，再切换到其他项目，即可确认移出列表。原文件和历史保留。
- **文件面板**：目录浏览、文本预览（≤512KB，带行号、复制与自动换行切换）、图片预览、文件名/内容搜索（`GET /api/files/search`，`names=1` 时仅按路径匹配供 `@` 补全使用且不读取文件内容、空查询列出浅层优先文件清单）；输入 `@` 触发文件自动补全并引用到消息中；工作台自身运行数据目录（`web/data`）不参与补全与全文搜索。
- **图片输入**：粘贴或选择图片，浏览器端压缩到最长边 1600px 的 JPEG 后随消息发送。
- **斜杠命令**：输入 `/` 弹出自动补全（pi 命令、扩展命令与技能，如 `/plan`、`/skill:*`）。
- **会话管理**：侧栏历史会话搜索、重命名；右侧「会话树」面板支持查看条目与从任意用户消息**分叉**；「更多」菜单支持**克隆当前会话**、**压缩上下文**、**导出 HTML**。
- **代码与终端阅读体验**：Markdown 支持 GFM 表格；代码块一键复制、自动换行开关（`localStorage` 持久化）；`bashExecution` 终端命令以独立样式条目展示（不冒充 AI 回复），终端输出按线程缓存，切换线程再切回不丢。
- **窄屏适配**：≤900px 时右侧面板为限宽抽屉并显示遮罩（点面板外关闭），从宽屏缩到窄屏会自动收起面板。
- **搜索**：侧栏按标题搜索历史会话与活动线程。
- **项目流程文档（关闭线程前）**：在设置中主动开启且项目至少连接一个可用资料库时，关闭线程前用独立无工具模型子进程根据本次会话记录生成/更新流程文档；先弹窗预览、可直接修改，点「确认保存并关闭」才写入资料库根目录 `项目流程 - <项目名>.md`（已有则更新）；取消或「不保存，直接关闭」不写文件，没有连接资料库则跳过。接口：`POST /api/library/flow-doc/preview|save|cancel`。

### P3 Codex 工作流
- **Git 变更面板（「变更」tab）**：基于 `git status --porcelain=v1 -z` 与 unified diff 解析（支持中文/非 ASCII/空格/引号文件名与重命名），按文件/按 hunk 展示；支持逐块**暂存 / 取消暂存 / 丢弃**，整文件暂存/取消/丢弃，内联评论「加入对话」，提交（可勾选提交前 `git add -A`）、推送、通过 `gh` 创建 PR；非 Git 项目提供「初始化 Git 仓库」按钮。
- **Local / Worktree 线程**：`＋ 新线程` 创建 Local 线程；`🌿 Worktree` 在独立分支 `pi-web/<slug>` 与 `~/.pi/agent/web-worktrees/<projectId>/<slug>` 中创建 Worktree 线程，支持关闭线程与移除 Worktree（删除目录和分支）。
- **集成终端**：底部抽屉（顶栏按钮或 Ctrl+` 快捷键切换），通过 pi RPC `bash` 在工作目录流式执行命令，输出不进入模型上下文；支持历史记录、清空、中止运行中的命令。

### P4 规模化
- **并行多线程**：每个线程独立 pi RPC 子进程，线程间互不阻塞；SSE 实时同步状态与事件。切换到其他线程再切回（或流式进行中刷新页面）会继续实时渲染后续 token，拉取 bootstrap 期间到达的事件排队补放，不丢消息也不重复拼接；流式刷新保留用户手动展开的思考/工具卡片状态。
- **资料库检索性能**：全文索引进程内缓存（按库 ID + 索引文件 mtime/size 校验，写盘/断开自动失效），不再每次检索/预览都重新读取并解析整个索引 JSON；Markdown ATX 标题线性扫描（无嵌套量词回溯）、段落行号 O(N) 游标推进、检索前全文快速预筛（无命中文件跳过拆段打分），降低大笔记库下的磁盘与 CPU 阻塞。
- **子代理**：内置扩展提供 `run_subagent` 工具（`pi --print --no-session` 独立执行，默认只读工具），可配置任务与模型。
- **系统面板（「系统」tab）**：展示 MCP 服务器、扩展包（`pi install/list`，支持安装/移除）、技能、扩展、提示模板，以及审批审计日志（`audit.jsonl` 最近 100 条）。
- **审批弹窗可靠性**：审批请求由服务端按线程缓存未决项（`pendingUi`），刷新浏览器或 SSE 重连时随 `hello` 重新下发恢复弹窗；前端提交防重复点击、提交失败保留弹窗供重试（成功后按弹窗 id 精确移除，不误删并行弹窗）；弹窗标题标注来源线程（非当前查看线程会额外提示）；弹窗超时、`agent_settled` 或线程退出时自动清理并通知前端关闭，不泄漏 `pendingDialogs` 计数。
- **跨线程待审批总览**：侧栏「待审批」区块实时列出所有线程的待处理审批（数量徽标、来源线程、命令摘要），活动线程条目也带「待审批」角标；点「处理 / 去该线程处理」会把该审批提到队首、切换到对应线程并弹出处理框。审批弹窗上的「**稍后处理**」只收起弹窗、不作答、保留队列，方便先从总览里挑选顺序再处理；新审批到达或全部处理完会自动恢复/清空。
- **审批审计日志**：每次工具调用决策（allow / ask-allow / ask-deny / block）写入 `web/data/audit.jsonl`，可在系统面板查看。
- **沙箱**：未实现（计划后置）。

## 架构与文件

```text
web/
├── server.mjs                  # 后端：多线程 worker 池、REST/SSE、Git/文件/元数据接口
├── git-diff.mjs                # unified diff 解析与单 hunk patch 构造（纯函数，可单测）
├── tests/                      # 安全门禁 / 路径越界 / Git hunk / worker 上限自动化测试
├── extensions/
│   ├── pi-web-kit.ts           # pi 扩展：审批门禁、/plan、update_plan、run_subagent、审计
│   └── command-safety.mjs      # 扩展与服务端共用的只读命令词法白名单与 git 加固
├── public/
│   ├── index.html
│   ├── style.css
│   └── app.js
├── data/                       # 运行数据（设置、项目、worktrees、审计、导出）
├── package.json
└── README.md
```

线程启动参数：`pi --mode rpc --no-approve [--session <path>] -e web/extensions/pi-web-kit.ts`，并通过环境变量 `PI_WEB_SETTINGS` 与 `PI_WEB_AUDIT_LOG` 注入设置与审计路径。注意 `--no-approve` 在 pi 中不是「自动批准工具」，而是**不信任项目本地 `.pi/` 目录**（不加载项目 `.pi/extensions` 与项目 `.pi/settings.json` 如 `shellCommandPrefix`），工作台扩展通过显式 `-e` 路径照常加载。子代理 `run_subagent` 同样使用 `--no-approve`，并附加 `--no-extensions --no-mcp --no-skills --no-prompt-templates --no-context-files`，任务经 stdin 传入（避免 `@` 开头被当成附件路径），中止/超时先 SIGTERM 再升级 SIGKILL 整个进程组。

## 关键接口（节选）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/events` | SSE 事件流（线程事件、审批弹窗、终端输出等） |
| GET | `/api/overview?projectId=` | 项目/线程/历史会话/Worktrees/Git 概览 |
| GET/POST | `/api/settings` | 读取 / 设置审批与复述开关：`{approvalMode?, restateConfirm?, projectId?, clearProject?}`；带 `projectId` 写项目级覆盖，不带写全局默认；某字段传 `null` 只清除该字段的项目覆盖（`override` 返回各字段是否被覆盖）；`clearProject: true` 清除该项目全部覆盖；GET 支持 `?projectId=` |
| POST | `/api/experiment/event` | 上报实验自定义事件（白名单 `event` + `threadId/projectId/taskId/group/data`），追加写入 `experiment-log.jsonl` |
| GET | `/api/experiment/log?limit=` | 读取实验日志（最新在前，默认 100 条，上限 500） |
| GET | `/api/sysinfo` | 服务地址、数据/设置/审计/实验日志路径、Agent 目录、Node 版本、线程上限（设置面板只读信息） |
| GET | `/api/model-default` | pi 默认服务商与模型 ID |
| GET/POST | `/api/projects` | 查看项目和任务计数 / 添加目录 |
| POST | `/api/projects/pick`、`/api/projects/rename`、`/api/projects/remove` | 选择文件夹 / 改显示名称 / 移出列表 |
| POST | `/api/threads`、`/api/threads/open`、`/api/threads/close` | 新建（local/worktree）/打开历史会话/关闭线程 |
| POST | `/api/threads/worktree/remove` | 移除 Worktree 目录与分支 |
| GET | `/api/thread/bootstrap?thread=` | 线程初始化（元信息、消息、模型、命令、统计等） |
| POST | `/api/thread/prompt`、`/api/thread/abort` | 发送消息（支持图片） / 中止运行 |
| POST | `/api/thread/restate` | 复述确认模式：生成待确认的大白话复述并返回一次性 `restateToken`（不发送到线程） |
| POST | `/api/thread/plan`、`/api/thread/plan/approve` | 切换 Plan 模式 / 批准并执行 |
| POST | `/api/thread/rename`、`/api/thread/compact`、`/api/thread/export` | 重命名 / 压缩 / 导出 HTML |
| GET | `/api/thread/tree`；POST `/api/thread/fork`、`/api/thread/clone` | 会话树 / 分叉 / 克隆 |
| POST | `/api/thread/bash`、`/api/thread/bash/abort` | 终端命令（流式事件） / 中止 |
| GET | `/api/files`、`/api/file`、`/api/files/search` | 目录、文件预览、搜索（`names=1` 仅文件名补全模式，空查询列出浅层优先文件） |
| GET | `/api/git/status`、`/api/git/diff` | Git 状态与 diff |
| POST | `/api/git/hunk`、`/api/git/file`、`/api/git/commit`、`/api/git/push`、`/api/git/pr`、`/api/git/init` | 逐块/按文件暂存·取消·丢弃、提交、推送、PR、初始化 |
| GET | `/api/meta`、`/api/audit`；POST `/api/meta/install`、`/api/meta/remove` | 系统元信息与审计 / 安装移除扩展包 |
| POST | `/api/thread/extension-ui-response` | 回传扩展弹窗响应 |

## 安全说明

- 服务默认只监听 `127.0.0.1`，**没有内置登录鉴权**，不要直接暴露到公网或挂到未鉴权的反向代理后面。
- **HTTP 来源校验（防 CSRF / DNS Rebinding）**：所有请求校验回环 socket、回环 `Host`、同源 `Origin` 与 `Sec-Fetch-Site`；`/api/*` 还要求自定义请求头 `x-pi-web-request: 1`（资料库沿用 `x-pi-library-request: 1`），POST 强制 `Content-Type: application/json`（跨站网页无法在不触发预检的情况下伪造自定义头，而跨站预检会被拒绝）。仅 `EventSource`（`/api/events`）与新窗口导航（`/api/export-file`）因无法携带自定义请求头而豁免自定义头检查，但仍受上述回环 Host/同源 Origin/`Sec-Fetch-Site` 校验保护。
- **导出文件隔离**：`/api/export-file` 返回的 HTML 带 `Content-Security-Policy: sandbox allow-scripts`（opaque origin），其中的脚本无法以工作台来源调用本机 API。
- **命令行参数与配置隔离**：主 worker 与子代理均以 `--no-approve` 启动，不信任项目本地 `.pi/` 配置与扩展；`ask` 模式下 `.pi/`、`.git/` 写入强制审批。
- **子进程超时强杀**：`restate` 与资料库问答子进程在超时/取消后先发 `SIGTERM`，宽限期后仍会执行 `SIGKILL` 兜底（不再被 `finish` 提前清掉定时器），并支持 `AbortSignal` 取消，临时工作目录在进程退出后清理。
- 审批门禁由 `web/extensions/pi-web-kit.ts` 实现，属于「护栏」而非内核级沙箱：pi 的 bash 仍以当前用户权限运行；「只读白名单」是收窄后的静态启发式判断，不能替代 OS 级只读沙箱。
- **只读模式一致执行**：`readonly` 下除扩展工具外，Web 端 Git hunk/文件/提交/推送/PR/init、Worktree 创建与移除、扩展包安装/移除同样返回 403；底部集成终端的非只读命令也会被拦截并写入审计（`ask`/`auto` 下手动终端由用户直接键入并负责）。项目级审批覆盖与全局规则一致生效。
- **只读命令护栏**：扩展与终端共用 `extensions/command-safety.mjs`，拦截拼接/重定向/替换与可写参数，并在 `git diff/show/log` 执行前自动插入 `--no-ext-diff --no-textconv`（插入在 `--` 之前），防止仓库 `.git/config` 的外部 diff/textconv 被拉起。
- **会话与路径边界**：打开会话时会话文件 realpath 必须位于 pi 会话目录内，且会话记录的工作目录必须位于已注册项目或 Worktree 内（自动归属对应项目）；文件预览校验符号链接真实目标不越界。线程池在无法淘汰空闲 worker 时达到 `PI_WEB_MAX_WORKERS` 会拒绝新建（429），不会无限创建子进程。
- **审计与性能**：审计日志超过 8MB 自动轮转（保留 `.1`）并以 `0600` 权限写入，查询只从文件尾部读取；历史会话索引按 mtime+size 缓存；系统元信息并行读取并做 15 秒缓存。服务退出时先 SIGTERM 并等待 worker 退出，超时再 SIGKILL 兜底。

## 测试

```bash
npm test                  # node:test 全部用例（安全/Git/会话边界 + 文件名补全/设置覆盖/服务信息/数据目录排除，共 10 项，隔离临时目录）
npm run test:library      # 资料库与复述门禁回归测试（110 项，不触碰 web/data）
npm run test:ui           # 真实无头 Chrome UI 回归（18 项，隔离假 pi；需本机 Playwright 与 Chrome，可用 PI_WEB_PLAYWRIGHT / PI_WEB_CHROME 指定路径）
npm run check             # 前后端 JS/MJS 语法检查
```

## 已知限制

- 沙箱隔离未实现（后置项）。
- 分叉/克隆时扩展会尽力立即写出会话文件（`pi-web-kit.ts` 的 `persistForkedSession` 依赖 pi 内部 `SessionManager._rewriteFile`/`flushed` 私有字段，pi 升级内部实现变更时可能静默失效）；如失效，刚分叉未发消息的新分支需先发送一条消息再导出/克隆。
- 压缩对话在上下文过小时会返回 `Nothing to compact (session too small)`（pi 行为）。
