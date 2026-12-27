# DSH（dsh-tui）Provider

把 DeepSeek Harness 的 ACP 入口（`dsh --profile acp`）接入 Paseo，让 Paseo 里启动的
agent 就是一个 DSH 会话。插件补上 DSH ACP 面没有的两件事：agent 头部的权限档位按钮，
和输入框里的 slash 命令。插件没有自己的界面，对话仍然在 Paseo 的常规 agent 视图里。

Paseo 通过 ACP 与 `dsh` 进程通信。插件负责这个子进程：启动 `dsh acp`，把三档权限
写进会话让 Paseo 渲染成按钮，自己应答模式切换，并向 Paseo 声明和应答 slash 命令。
会话、工具、模型调用与持久化仍由 `dsh` 完成。

使用前需要在 daemon 的 `PATH` 上有可用的 `dsh`（0.2.x），或用 `DSH_BIN` 指向它，
并要求 Paseo 0.20.0 或更新。插件不会下载、安装或更新 DSH，也不会修改 DSH 的配置文件。
模型、reasoning effort 和 skills 取决于你 DSH 安装里 `acp` profile 的组合，请在 DSH
侧配置。daemon 环境里的 `DSH_PERMISSION_MODE` 决定新建 agent 的默认档位。

图片输入同样可用：ACP 只在 `initialize` 时按 `acp` 行组合出的路由声明一次
`promptCapabilities.image`，Paseo 只有看到这条声明才会提供附件入口。transport 会读取
组合后的 profile（`dsh --profile acp --dump-config`），在该路由不支持图片时，用临时
`--patch` overlay 把 `acp` 行指向本插件自己的 `DSH_ACP_PROVIDER`/`DSH_ACP_MODEL` 覆盖，
或 profile 自己的 `agent-default-model`，并重新 `initialize` 一次；只有重试确实声明了
图片能力才保留该 overlay。每次验证都会重新读一遍组合后的 profile（不按进程缓存），
所以之后改动 `agent-default-model` 或它所在的 provider，会在下一次连接时直接生效，
不需要重载插件。若 `agent-default-model` 不在显式配置的 `llm-pi-ai` 模型列表里，插件会
按 DSH 自身的模型发现协议查询该 provider 的目录（provider 可位于 `providers` 字典或独立
的 `@deepseek-ai/dsh-llm-pi-ai/provider` 行）：模型仍存在且声明 image 输入时，通过临时
overlay 把它补回模型列表；模型已失效或只支持文本时，则回退到 profile 里已有的图片模型。
模型条目未写 `input` 时，provider 的 `defaultInput` 也会被计入图片能力。继承 DSH 内置目录
（未显式写 `models`）的 provider 不会被改写成单模型列表，以免覆盖整个内置目录。
`/status` 会显示当前使用的路由及其来源；验证失败的候选会冷却十分钟后再重试。

三档权限分别是：只读（工作区内可读，写操作与 shell 副作用被沙箱拦住）、工作区写入
（会话工作区内可读写，越权时走审批）、完全访问（无文件系统沙箱、无审批提示）。输入框
支持 `/permission`、`/effort`、`/model`、`/status`、`/cost`、`/compact`、`/clear`
和 `/help`。模型与 reasoning effort 同时出现在 Paseo 常规选择器里，因为写入的就是
DSH 自己的配置项。

数据与权限：插件不上报遥测；只在
`~/.paseo/plugin-data/paseo-dsh-tui/session-aliases.json` 保存会话 ID 别名，用于权限档位
重建原生会话后仍能按 Paseo 认识的 ID 恢复。提示词与工具结果经
`dsh` 进程发往该 DSH 安装里配置的模型路由，图片也走同一条链路。插件启动的 `dsh` 进程
继承 daemon 的环境变量，这是它拿到自己凭据的途径；仅当 `agent-default-model` 不在组合
后的显式模型列表里时，插件才会读取 provider 的 `apiKeyEnv`（来自 daemon 环境变量或
`$DSH_HOME/.env` / daemon 工作目录的 `.env`），用于请求一次对应协议的目录校验；密钥不会
被记录或持久化。每个 agent
会话对应一个 `dsh` 进程；只有在会话打开后、首个用户回合之前改动权限档位，或 profile 的 ACP 路由
不支持图片需要验证一条支持图片的路由时，才会重启该进程（验证失败后会冷却十分钟再
重试）。验证会在临时目录里留一个权限 0600 的小
`--patch` 文件，插件卸载时删除；DSH 自己的配置文件不会被修改。Paseo 查询 provider
状态时会执行 `dsh --version`，判断 ACP 路由时会执行 `dsh --profile acp --dump-config`。
会话日志保存在 DSH 自己的存储里。

限制：会话已有用户回合后不能再改权限档位，因为 DSH 会把策略写进会话日志；插件会明确
报错而不是假装生效。DSH 实现的是 `session/resume` 而非 `session/load`，插件对 Paseo
声明 `loadSession` 并把 `session/load` 映射到 `session/resume`；恢复时 DSH 不回放旧
对话记录，时间线由 Paseo 自己的持久化提供。`/compact`、`/plan`、`/goal`、`/feedback`
在 ACP 上没有通道。reasoning effort 的可选值随所选模型变化。图片能力取决于 ACP 路由和
当前 model：`/model`（或 Paseo 的模型选择器）切到不声明 image 输入的模型后，图片会在
对话里被拒并给出解释。profile 里没有任何支持图片的路由，且没有可被 provider 目录确认
为图片模型的缺失 `agent-default-model` 可恢复时，provider 保持纯文本。
