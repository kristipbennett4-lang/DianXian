# 点线 · DianXian

在一条 Codex 聊天里同时推进几件事。把关键回合钉在主线上，从某个问题拉出分支，等结果回来后再决定把哪一条结论带回去。

A native macOS workspace for Codex. Trace a conversation as a map, explore branches, and run independent tasks in parallel. The interface is in Simplified Chinese.

**2.13.0 · build 52**　应用名称为「项目与聊天」。这是独立社区项目，与 OpenAI 无隶属关系。

## 先试一次

1. 在 Codex 桌面端打开一个测试项目，完成至少一轮对话。打开「项目与聊天」，在左栏选中这条聊天。
2. 按 **⌘2** 打开点线。选择一轮对话接到主线，从想单独讨论的问题开分支。点项目名旁的「主控」看各分支进度。
3. 需要同时改文件时，先提交或备份项目。开启「并行执行」，选择可用的模型档位，点「多项执行」，试着分两行发送下面的任务。

```text
A：在 guide.md 写三步首次使用说明。
B：在 checklist.md 写五条发版前的检查项。
```

先完成的任务可以单独追问。打开「查看写入记录」核对文件，再决定是否把结果带回原聊天。并行执行最多同时运行五项，各自消耗 Codex 额度。独立任务使用项目副本，成功后可自动写回普通文件，遇到冲突时请检查结果副本。

| 快捷键 | 用途 |
| --- | --- |
| ⌘1 | 回到原聊天 |
| ⌘2 | 查看主线、分支和并行任务 |
| ⌘3 | 跨聊天查找旧回合和执行记录 |
| ⌘J | 找回草稿 |
| ⌘/ | 打开操作指南 |

## 在 Mac 上构建

需要 macOS 13 或以上、Xcode Command Line Tools（含 Swift 和系统 Python 3.9+），以及已登录的兼容 Codex 客户端。缺少开发工具时，先运行 `xcode-select --install` 并等安装完成。无需 npm install。

```sh
git clone https://github.com/kristipbennett4-lang/DianXian.git
cd DianXian
sh build-app.sh
open "build/项目与聊天.app"
```

构建脚本只在本地编译和临时签名，保留已有应用。再次构建可指定新文件名，例如 `sh build-app.sh 点线测试.app`。各版本共用应用标识与本地数据，请先正常退出旧版。

程序优先使用 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`，其次查找进程 PATH 中的 `codex`。如果只有终端能找到 CLI，退出应用后，在仓库根目录运行下面的命令。

```sh
command -v codex
"./build/项目与聊天.app/Contents/MacOS/WorkspaceClient"
```

需要兼容的 Codex app-server 和本机项目记录。桌面端目录格式、模型选项或登录方式不同，可能导致项目列表为空或部分功能不可用。仓库不附带 Codex 运行时、账号或云端聊天数据。

## 数据与权限

- Swift 窗口通过本机回环地址连接 Python 服务。应用读取本机 Codex 目录和会话，项目记录、草稿和附件可能含私密内容。请勿上传 `~/.codex`、`~/Library/Application Support/Codex Workspace` 或实际项目的运行日志。
- 发送消息或启动任务会通过你的 Codex 登录调用模型，可能包含选中的上下文和附件。仅在可信项目中开启执行，先用可丢弃的副本试跑。
- 原聊天处于占用状态时，先核对发送目标和回执。并行任务的进度显示在点线中，手动「带回原聊天」会生成待确认草稿。

## 开发与测试

`Workspace*.swift` 管理原生窗口、文件和偏好设置。`site/` 包含 WebKit 界面。`server.py` 提供本机服务，`data.py` 连接 Codex，`project_book.py` 记录阶段与分支，`execution_files.py` 处理副本和写回。图标可用 `swift DrawProjectChat.swift` 重新生成。

在仓库根目录运行测试。Python 用例使用临时数据和模拟回复，其中两项需要允许监听 127.0.0.1。界面逻辑测试需要 Node.js 22 或以上。

```sh
for test_file in verify-*.py; do python3 -B "$test_file" || exit 1; done
node --test verify-*.mjs
```

## 许可证

[MIT](LICENSE)
