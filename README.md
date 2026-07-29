# leetcode-cli

一个用 Node.js + Ink 实现的 LeetCode 终端客户端。它面向两种使用方式：

- 用 TUI 找题、看题、Run 和 Submit；
- Agent 或脚本调用稳定的 headless 命令与单行 JSON 输出。

`lc` 是普通前台进程：启动时工作，退出后结束，不安装 daemon、不监听文件，也不会在后台同步。

> 本项目使用 LeetCode 网页内部接口，不是官方 SDK。接口和风控都可能变化，当前 Provider 明确标记为 experimental。

## 安装与启动

要求 Node.js 24 LTS 与 pnpm 10：

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm link --global
```

如果机器上尚未安装 pnpm，可以在 Node 24 下先执行 `corepack enable pnpm && corepack install`，也可以执行 `npm install --global pnpm@10.15.1`。Corepack 只负责在安装/开发阶段选择仓库锁定的 pnpm 版本；已经 link 的 `lc` 由 Node 直接执行，不经过 Corepack 或 pnpm。

如果全局 pnpm bin 目录尚未加入 PATH，运行 `pnpm setup` 并重新打开终端。`lc` 指向构建后的 `dist/bin.js`；`pnpm check` 已包含 build，之后修改源码只需重新执行 `pnpm build`，无需重复 link。

从 Bun 版本迁移的本机应先在仓库目录解除旧链接，避免 PATH 继续命中 `~/.bun/bin/lc`：

```bash
bun unlink
pnpm build
pnpm link --global
```

之后在任意解题目录中运行：

```bash
lc
```

交互式 `lc` 与 `lc tui` 都会打开 TUI。命令会把启动时的当前目录固定为源码安全边界；TUI 不创建、打开或监听代码文件，你仍然在 VS Code 中正常编辑。

以下环境不会自动启动 TUI，而会保留 headless 行为：stdin/stdout 不是 TTY、`CI` 已启用、`TERM=dumb`，或设置了 `LEETCODE_CLI_NO_TUI=1`。因此管道和 Agent 调用不会意外进入交互界面。

开发时也可以直接运行：

```bash
pnpm start
pnpm headless -- capabilities --format json
```

## TUI 使用

当前内置三个公开题单：

- LeetCode 75
- Top Interview 150
- Top 100 Liked

基本路径是：

```text
题单 → 章节/题目列表 → 完整题面 → Template / Run sample / Submit → 结果与本地历史
```

主要按键：

| 按键 | 行为 |
|---|---|
| `j` / `k`、方向键 | 移动或滚动 |
| `Enter` | 打开或确认 |
| `Esc` | 返回上一页 |
| `t` | 选择语言并查看 LeetCode 官方 starter template（例如 `class Solution`） |
| `r` | 对当前题执行 LeetCode Run Code，仅使用题目的 sample input |
| `s` | 进入 Remote Submit；发送前仍需确认 |
| `h` | 查看当前题、当前账号的本地 Submit 历史与源码快照 |
| `a` | 认证状态、浏览器登录与本地 logout |
| `R` | 在题单页显式刷新在线题单 |
| `q` | 退出 |

Run / Submit 时输入相对于 TUI 启动目录的源码路径，例如：

```text
src/temp/two-sum.ts
```

TUI 会拒绝绝对路径、`..` 越界、逃逸根目录的 symlink、目录、二进制文件和大于 256 KiB 的文件。语言会根据扩展名与当前题目的 `codeSnippets` 交叉推断，但每次都显示并允许覆盖；`.sql` 等多义扩展名要求人工选择。路径和语言只在当前进程内按题目记忆。

题面会被转换为适合终端阅读的语义文本，包括标题、段落、列表、代码、样例、约束、链接、图片 alt/URL 和简化表格。不会拉取题解或评论。

题目页按 `t` 后可以从该题实际返回的语言列表中选择，并预览 LeetCode 官方 `codeSnippets`。TUI 预览适合阅读和在短模板上直接框选；若要保证缩进、长行和全部分页内容原样复制，请使用 headless 命令：

```bash
lc template two-sum --lang typescript
lc template two-sum --lang typescript > solution.ts
```

命令的默认输出只有模板源码；CLI 不添加标题、Markdown fence 或终端控制序列。`--lang` 接受 `cpp`、`python3`、`typescript` 这类 `langSlug`，而不是语言显示名。它也可以接入本机的 `pbcopy`、`wl-copy` 或 PowerShell `Set-Clipboard`；CLI 本身不会在选择语言时静默覆盖系统剪贴板。示例中的 `>` 是 shell 重定向，会覆盖同名文件。

## 认证

读取公开题单和公开题目不要求登录。Remote Run / Submit 需要：

- `LEETCODE_SESSION`
- `csrftoken`（环境变量名为 `LEETCODE_CSRF_TOKEN`）

推荐通过 TUI 的 Auth 页或以下命令登录：

```bash
lc auth status
lc auth login
lc auth logout
```

`auth login` 会启动独立、临时、可见的 Chrome/Edge Profile。账号、密码、SSO、2FA 和 CAPTCHA 都由用户在浏览器中完成；CLI 只读取登录后产生的 Cookie，用 `userStatus` 验证，再写入用户配置文件。它不会读取日常浏览器 Profile。启动顺序是显式的 `LEETCODE_CLI_BROWSER_PATH`、Chrome channel、Edge channel，最后才回退到自动发现的浏览器路径。

Cookie 以明文 TOML 保存在：

- macOS / Linux：`~/.leetcode-cli/config.toml`
- Windows：`C:\Users\<用户名>\.leetcode-cli\config.toml`

文件只包含 CLI 获取的 Cookie、账号名和保存时间，不包含 LeetCode 密码。写入使用同目录临时文件和原子替换；在 POSIX 平台上目录和文件权限分别设为 `0700` / `0600`，Windows 则继承用户 Profile 的 ACL。明文的取舍是减少原生依赖与系统弹窗，但同一系统用户下运行的其他进程仍可能读取它，因此不要把该文件提交到 Git、上传网盘或发送给其他人。

每台设备推荐各自运行一次 `lc auth login`。手工复制配置文件也能复制当前 Session，但该 Cookie 等同于登录权限，而且可能被 LeetCode 失效；CLI 不提供自动跨设备同步。早期 Bun/系统钥匙串版本的凭据不会自动迁移或删除，升级后重新登录一次即可；确认新配置可用后，可自行在 Keychain Access 或 Windows Credential Manager 中删除旧的 `leetcode-cli` 条目。

也可以在启动 `lc` 的 shell 中提供两个环境变量。Node 版本不会自动读取当前项目的 `.env`，避免 CLI 意外继承无关项目的秘密；如需环境变量认证，请由 shell、密码管理器或显式的 Node `--env-file` 流程注入。环境变量优先，并被视为只读覆盖：存在覆盖时，浏览器登录和本地 logout 不会暗中修改配置文件。若要改用浏览器登录，先 unset 这两个变量；空赋值同样算显式覆盖。

不要把 Cookie 放进命令参数、issue、聊天或版本控制。CLI 不打印凭据，也拒绝把它们发送到自定义 origin。

## 提交历史与失败语义

每次由本 CLI 发起的 Remote Submit 都会在本地保存：

- 当前账号与题目 ref；
- 实际发送的源码快照、SHA-256、路径和语言；
- 本地 attempt id、远端 submission id 与时间；
- Accepted / Wrong Answer 等终态结果，或明确的未知状态。

写入顺序是：

```text
prepared（先保存源码）
  → Submit POST
  → pending（附加远端 id）
  → completed / unknown
```

Submit POST 若遇到网络超时、5xx 或缺失 submission id，不会自动重试，因为第一次请求可能已经在远端创建成功。记录会进入 `start_unknown`，CLI 会要求先检查 LeetCode 提交历史，以免重复提交。已经拿到 id 但轮询失败时，记录进入 `unknown`，之后仍保留源码和远端 id。

本地记录按 `leetcode:<titleSlug>` 与在线题单动态关联，所以同一道题出现在多个题单时会共享完成徽标；不导入 LeetCode 过去的远端提交历史，也不伪造本地 AC。

数据库默认位置：

- macOS：`~/Library/Application Support/leetcode-cli/attempts.sqlite3`
- Linux：`$XDG_DATA_HOME/leetcode-cli/attempts.sqlite3`，否则 `~/.local/share/...`
- Windows：`%LOCALAPPDATA%\leetcode-cli\attempts.sqlite3`

测试或便携环境可用 `LEETCODE_CLI_DATA_DIR` 改变目录。数据库目录和文件在支持 Unix 权限的平台分别限制为 `0700` / `0600`。

## Headless / Agent 接口

```bash
lc capabilities --format json
lc catalog list --format json
lc catalog show leetcode-75 --format json
lc problem two-sum --format json
lc template two-sum --lang typescript
lc template two-sum --lang typescript --format json

lc run ./solution.ts \
  --slug two-sum \
  --lang typescript \
  --input-file ./input.txt \
  --format json

lc submit ./solution.ts \
  --slug two-sum \
  --lang typescript \
  --yes \
  --format json
```

Headless 命令保持显式参数：`template`、Run 和 Submit 都不会推断 `--lang`，Submit 始终要求 `--yes`，也不会隐式打开浏览器。`template` 的默认 text 输出是 LeetCode 返回的原始 starter code，可直接重定向到文件或交给 Agent；使用 `--format json` 时仍返回下述标准 envelope。`catalog` 是匿名访问，`--refresh` 可绕过进程内缓存。

`--format json` 保证 stdout 只有一个 `lc-cli.response/v1` JSON envelope：

```json
{"schema":"lc-cli.response/v1","ok":true,"command":"problem","data":{}}
```

领域错误同样结构化：

```json
{"schema":"lc-cli.response/v1","ok":false,"command":"submit","error":{"code":"AUTH_REQUIRED","message":"..."}}
```

退出码：

| 退出码 | 含义 |
|---:|---|
| `0` | 命令成功，判题为 Accepted |
| `2` | 参数、用法或 TTY 条件错误 |
| `3` | 缺少认证、会话失效或浏览器认证错误 |
| `4` | 网络、限流、远端协议、起始状态未知或轮询失败 |
| `5` | 本地记录、题目或文件错误 |
| `10` | 得到有效判题结果，但不是 Accepted |
| `70` | 未预期内部错误 |

Wrong Answer 等结果仍是 `ok: true`、`accepted: false`，退出码为 `10`。认证网络故障不会被误判为登录失效。

## 当前边界

当前版本包含在线题单、在线题面、官方 starter template 预览与原始输出、Remote Run / Submit、浏览器辅助登录、TUI 与本地提交历史。

它暂不包含本地 OJ、本地编译/沙箱、隐藏测试、题解/评论、LeetCode CN、远端历史导入、VS Code 扩展或单文件可执行分发。这里的 “Run” 仍然是 LeetCode Remote Run Code，不是本地判题。

浏览器登录运行在 Playwright 正式支持的 Node.js runtime 上，当前使用 `playwright-core` 控制本机已安装的 Chrome 或 Edge。企业浏览器策略、网络代理和 LeetCode 风控仍可能阻止自动化登录。本 Sprint 的本地安装方式是构建后执行 `pnpm link --global`，尚不提供单文件可执行分发。
