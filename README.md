# 日常工作台

当前修复版：**1.0.5**。1.0.5 适配 DSH 0.4 的 workspace v3：临时任务工作区目录改由 `defaultEnvironmentId` 对应的环境主目录读取，同时兼容 0.3.x 的 `workspace.path` 写法，修复新建任务时报 `The native workspace does not belong to this task directory` 的问题。1.0.4 将 Host 侧捆绑的 Cordis 与 Typert 协议升级到 DSH 0.3.0-rc.3 随附版本（Cordis 4.2.1），修复 0.3.0 上 `ctx.root` 被移除导致 `dailyWorkspace` 服务无法启动、临时任务报 `active Service "dailyWorkspace" is unavailable` 的问题；1.0.3 把网页聊天页头收敛为单行工具栏，并把登录状态说明改成登录页上的一行提示；1.0.2 修复了 1.0.1 完全重启 DSH 时的客户端依赖声明错误，并增加任务接口初始化错误隔离。

为 DeepSeek Harness 桌面版提供两个独立入口：

- **DeepSeek 网页聊天**：在应用内打开 `https://chat.deepseek.com/`，由用户自行登录并使用官网聊天。页面顶部只有一条紧凑工具栏（后退、前进、刷新、页面名称与地址、官网首页），登录提示只在官网登录页以一行小字出现。插件不创建智能体会话，不调用 Harness 模型 API，也不读取或转发官网聊天内容。
- **临时任务**：输入标题即可创建独立目录和原生智能体会话。任务文件按 `inputs/`（材料）、`work/`（中间文件）、`outputs/`（交付成果）分类，任务根的 `AGENTS.md` 提供使用约定。

通过本插件“新建任务”创建的临时任务，默认保存在系统“文档”目录下的 `deepseek-harness/temporary-tasks/日期/task-稳定标识/`。`task.json` 记录任务与原生工作区、会话的关联。改名保留目录位置；归档保留文件与会话，并以 DSH 原生归档状态为准。正在运行的任务由原生系统拒绝归档，插件不会替用户停止它。DSH 原有“新会话”仍沿用其当前工作区；需要新的独立任务目录时使用本插件入口。

点击“继续任务”回到原生会话；“任务文件”提供三个分区与任务目录入口，文件夹通过系统文件管理器打开。网页聊天使用官网自己的历史，临时任务使用 DSH 的历史，两者分开管理。

## 安装与使用

通过 DSH 原生插件管理安装本地 bundle。本包只插入自己的插件行，不替换官方预设、不修改安装包。安装后的侧栏显示上述两个入口。

其他设备可从 `https://github.com/yubuhui/dsh-daily-workspace` 克隆本仓库，在 DSH 中安装该 bundle 并启用；仓库内的 `dist/` 是预构建产物，可直接加载，无需先运行构建。

网页聊天依赖 DSH 桌面原生 browser v1 桥。登录状态在同一个 DSH 进程内有效，切换面板不会丢失。DSH 桌面为内嵌网页分配的是**进程内、每次启动随机命名的临时存储分区**（宿主主进程里是 `dsh-sidebar-browser-<随机 UUID>`，不带 `persist:` 前缀），Cookie 与 Web storage 都不写入磁盘，所以退出 DSH 后登录状态随之清除，重启需要重新登录。该分区由宿主分配，并在挂载 guest 时校验（分区名不匹配会被拒绝），插件只能用宿主给出的分区；官网的登录 Cookie 也是 HttpOnly，页面脚本读不到，因此插件也无法代为保存登录。这是 DSH 内置浏览器的隔离策略，不是本插件的设置项，也不由本插件决定。若官网拒绝某种内嵌登录方式，插件保留官方提示，不绕过登录策略。普通浏览器访问的 DSH Web UI 会显示桌面能力不可用提示。

网页问答由官网处理，按官网账号和服务规则使用。智能体任务仍按 DSH 当前选择的模型通道使用额度。

## 维护与回退

- 插件管理器中停用或移除本 bundle，即可移除新增入口；任务目录和原生会话保留。
- 目录管理支持一个 Host 进程内的并发和请求重试。多个独立 Host 同时写入同一个任务根不在支持范围。
- 外部删除已绑定的原生工作区后，插件会报告绑定失效，保留原文件供恢复。
- 本包只依赖公开的 Cordis/Typert 服务与版本化桌面 browser 桥。升级 DSH 后仍应检查加载状态、网页入口和任务恢复；本包不会自动改写官方配置来适配未知版本。
- 构建脚本从 `.sdk/node_modules` 解析 DSH 0.3.0-rc.3 随附的 `@deepseek-ai/dsh-typert-protocol`、`@deepseek-ai/cordis`（4.2.1）等包并打入 `dist/`，该目录随仓库保存。`esbuild` 与 `zod` 从本包 `devDependencies` 解析，先运行 `npm install`，再运行 `node scripts/build.mjs`（可传 `host` 只重建 Host 产物）。升级 DSH 后需替换 `.sdk/node_modules` 内对应版本的包再重建。

开发环境安装本包 devDependencies 后运行 `npm run build` 与 `npm test`。完整源代码与测试随交付副本保存；安装包使用预构建的 `dist/`，运行无需构建工具。

冷启动协议回归可设置 `DSH_REAL_SDK_ROOT` 后运行 `test/remote-scope.test.mjs`；没有对应真实 SDK 时会明确跳过。每次发布还应实际完全退出并重开 DSH，核对新进程、主界面、插件入口及错误日志，热加载成功不能替代这项验证。

## 实现来源

图标为本插件原创。构建产物包含 MIT 许可的 Zod 及 DeepSeek Harness `dsh-typert-protocol/remote-info` helper；原生宿主与 React 由 DSH 提供。
