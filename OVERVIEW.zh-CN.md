# DSH（dsh-tui）Provider

把 DeepSeek Harness 的 ACP 入口（`dsh --profile acp`）接入 Paseo，让 Paseo 里启动的
agent 就是一个 DSH 会话。插件补上 DSH ACP 面没有的两件事：agent 头部的权限档位按钮，
和输入框里的 slash 命令。插件没有自己的界面，对话仍然在 Paseo 的常规 agent 视图里。

Paseo 通过 ACP 与 `dsh` 进程通信。插件负责这个子进程：启动 `dsh acp`，把三档权限
写进会话让 Paseo 渲染成按钮，自己应答模式切换，并向 Paseo 声明和应答 slash 命令。
会话、工具、模型调用与持久化仍由 `dsh` 完成。

使用前需要在 daemon 的 `PATH` 上有可用的 `dsh`（0.2.x），或用 `DSH_BIN` 指向它，
并要求 Paseo 0.20.0 或更新。插件不会下载、安装或更新 DSH，也不读写 DSH 的配置文件。
模型、reasoning effort 和 skills 取决于你 DSH 安装里 `acp` profile 的组合，请在 DSH
侧配置。daemon 环境里的 `DSH_PERMISSION_MODE` 决定新建 agent 的默认档位。

三档权限分别是：只读（工作区内可读，写操作与 shell 副作用被沙箱拦住）、工作区写入
（会话工作区内可读写，越权时走审批）、完全访问（无文件系统沙箱、无审批提示）。输入框
支持 `/permission`、`/effort`、`/model`、`/status`、`/cost`、`/compact`、`/clear`
和 `/help`。模型与 reasoning effort 同时出现在 Paseo 常规选择器里，因为写入的就是
DSH 自己的配置项。

数据与权限：插件不发起网络请求，不上报遥测，也不存储任何数据。提示词与工具结果经
`dsh` 进程发往该 DSH 安装里配置的模型路由。插件启动的 `dsh` 进程继承 daemon 的环境
变量，这是它拿到自己凭据的途径；插件本身不读取凭据。每个 agent 会话对应一个 `dsh`
进程，只有在首个用户回合之前选择权限档位时才会重启该进程；Paseo 查询 provider 状态
时会执行 `dsh --version`。会话日志保存在 DSH 自己的存储里。

限制：会话已有用户回合后不能再改权限档位，因为 DSH 会把策略写进会话日志；插件会明确
报错而不是假装生效。DSH 不提供 `session/load`，所以 Paseo 显示 `Persistence: false`，
daemon 或插件重启后 agent 不会自动重开。`/compact`、`/plan`、`/goal`、`/feedback`
在 ACP 上没有通道。reasoning effort 的可选值随所选模型变化。
