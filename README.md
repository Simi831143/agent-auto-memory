# DSH Auto Memory

DeepSeek Harness 的本地项目记忆插件。主模型在新会话收到 `MEMORY.md` 的可见条目，再打开当前任务需要的主题文件。保存判断由主模型依据四类指引完成。主题文件和人工维护的索引各自提交。

```text
会话 A 的纠正、偏好或项目背景
    → 主模型决定是否保存
    → 写主题 Markdown → 单独更新 MEMORY.md

会话 B 的首个主请求
    → 主模型收到 MEMORY.md → 自行挑选 → memory_read 打开正文
```

## 安装

需要 Node.js 24.9 或更新版本、pnpm，以及 DeepSeek Harness 0.2.2（从 0.2.2-rc.4 起）。先在插件目录构建，再通过 DSH 的插件命令选定一个 profile。

```powershell
Set-Location E:\Project\dsh-auto-memory
pnpm install
pnpm run build
dsh plugin --profile headless add .
```

Web 使用 `dsh plugin --profile web add .` 并重启 Web profile。链接安装会从这个 checkout 加载构建产物，改代码后用 `pnpm run build` 重建并重启。也可以执行 `pnpm pack`，把生成的 tarball 安装到目标 profile。

`dsh --profile headless --dump-config` 可以核对是否挂载了 `auto-memory`。如果从同级 DSH 源码仓库的构建产物运行，将这些命令里的 `dsh` 换成 `node E:/Project/deepseek-harness/apps/cli/lib/bin.js`。

## 试用

进入一个已配置模型路由的本地项目目录，运行两次 headless。每次运行默认新建独立会话。

```powershell
dsh --profile headless "记住：这个项目滚动发布期间，新旧服务都会写库。以后审数据库迁移时先检查两个版本能否同时写入。"
dsh --profile headless "这个项目审数据库迁移时，需要优先确认哪条惯例？"
```

使用 `--json` 可观察模型是否调用了 `memory_read`，以及工具是否成功。输入 `/memory` 可查看当前项目的记忆目录与访问模式。Git 仓库的子目录和 linked worktree 共用一份记忆。默认位置为 `$DSH_HOME/memory/projects/<可读项目路径>/`。例如 `E:\Project\claude-mem` 使用 `E--Project-claude-mem`。

项目目录按 Claude Code 2.1.332 的规则保留 Windows 路径的大小写，并将非 ASCII 字母数字替换成 `-`。目录名超过 200 个字符时保留前 200 个字符，再加由原路径计算的短后缀。两个路径生成同一个目录名时会共用目录。

已初始化的记忆目录可直接编辑 Markdown。插件写操作会检查读到的文件版本，并对其他插件写操作加锁。外部编辑器有自己的保存时机，手工修改同一篇笔记时宜等正在运行的工具结束。

可以直接对模型说“这次忽略项目记忆”或“忘掉那条数据库迁移惯例”。本次忽略靠模型遵循当前请求。忘记通过文件编辑或删除移除正文、简介和索引里的对应内容。已有会话中的模型输入和工具结果按会话日志的规则保留。

## 配置

在所用 profile 的 `cordis.patch.yml` 中覆盖下列行，或作为调用时的 `--patch` 文件传入。

```yaml
- id: auto-memory
  config:
    root: !!js dshHomePath('memory', 'projects')
    loadingMode: index
    access: read-only
```

| 配置 | 默认值 | 含义 |
| --- | --- | --- |
| `root` | `$DSH_HOME/memory/projects` | 本机用户的数据目录。覆盖值必须为绝对路径。 |
| `loadingMode` | `index` | 阶段 1 的目录模式。 |
| `access` | `read-write` | `off` 关闭记忆；`read-only` 保留查看能力；`read-write` 允许当前项目的记忆工具写入。DSH 本身的只读权限仍可关闭写入。 |
| `maxFileBytes` | `1048576` | 单文件大小限制。索引开场还受 200 个可见行和 25,000 个 JS 字符代码单元限制。 |

阶段 1 使用 `memory_read`、`memory_list`、`memory_write`、`memory_edit`、`memory_delete`。这些工具通过 DSH 工具注册表与执行策略，对当前项目的记忆目录进行窄授权。工作区内的常规文件操作继续使用 DSH 自带工具。配置设为 `off` 时，插件不加载索引，也不注册这组工具。

## 实现与验证

- `src/index.ts` 注册保存规则并加载非空索引。索引以 DSH 已有的运行时上下文入日志。成功提交摘要检查点后，下一次主请求读取磁盘上的索引。历史会话输入沿用各次记录的内容。
- `src/store.ts` 负责逐文件的版本校验、跨进程写锁、原子替换和缺失索引修复。已有空索引会保留。补建条目用文件名作标题，附上可用的简介。列举主题时返回 frontmatter 的 `name`，用于定位正文里的 `[[name]]` 引用。读写以 UTF-8 Markdown 为单位，旧主题上的自定义字段可往返保留。
- `src/paths.ts` 从会话的原始工作目录确定项目身份，约束工具路径并拒绝记忆目录中的链接和 junction。
- `pnpm test` 编译插件并运行本地验收。测试使用临时目录，模拟模型测试不消耗 API 密钥。
- `pnpm run test:headless` 用本机 DSH CLI 和回环模型服务测试安装、保存、按索引读取、跨会话更新和删除、worktree 共享、相邻 clone 隔离、只读和关闭。运行前把 `DSH_TEST_CLI_ENTRY` 指向 DSH CLI 的 `lib/bin.js`，可额外用 `DSH_TEST_PLUGIN_PACKAGE` 指定要验收的 tarball。

这份工程提供本机单用户项目的默认索引模式。可选自动召回、后台提取和低频整理属于后续阶段。
