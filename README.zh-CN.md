# luna-tools

[English](README.md)

一组与具体产品无关的小命令行工具，给插件开发者经 Universal Audio 的 **LUNA Builder SDK** 连接正在运行的 LUNA（`ws://127.0.0.1:4718`）使用。

在真 LUNA 上观察到的行为笔记见 [docs/FACTS.md](docs/FACTS.md)。

这是一个独立项目，与 Universal Audio 没有关联，也未获其认可。LUNA 是 Universal Audio, Inc. 的商标。本仓库不包含 LUNA Builder SDK，请按它自己的许可自行安装。

## 环境要求

- **Node.js >= 22**（零运行时依赖）
- 正在运行且已登录的 **Universal Audio LUNA**
- **LUNA Builder SDK**（本仓库不包含 SDK，请直接向 Universal Audio 获取）

通过环境变量 `LUNA_SDK` 或命令行参数 `--sdk <dir>` 指定 SDK 的 `dist` 目录：

```sh
export LUNA_SDK=/path/to/luna-sdk/dist
```

Windows PowerShell：

```powershell
$env:LUNA_SDK = "path\to\luna-sdk\dist"
```

## 命令

所有命令都支持：

- `--url <ws-url>` — LUNA WebSocket 地址（默认 `ws://127.0.0.1:4718`）
- `--sdk <dir>` — LUNA Builder SDK 的 `dist` 目录（覆盖 `LUNA_SDK`）
- `--json` — 不管结果如何，都在 stdout 输出正好一个 JSON 对象；格式和全部错误代码见 [docs/JSON.md](docs/JSON.md)（英文）
- `--exit-with-stdin` — 标准输入结束时，像收到 `SIGINT` 一样停下并收拾（退出码 `4`）；不加这个选项就从不读标准输入
- `-h`, `--help` — 显示帮助信息

### `luna-tools status`

报告 LUNA 版本、`io_buffer_size`、采样率、音频引擎是否启用及类型、正在使用的驱动名，以及开着的工程数量。**不会打印**别人工程的名字。

### `luna-tools plugins <pattern> [--cache <file>]`

在 `/plugins` 中按不分大小写的子串搜索名字或 ID，并检查 LUNA 的 VST3 插件缓存文件（`vst3.json`）。

- Windows 默认缓存路径：`%LOCALAPPDATA%\Universal Audio\workspace\plugin_cache\vst3.json`。
- macOS 默认缓存路径（**未验证的猜测路径**）：`~/Library/Application Support/Universal Audio/workspace/plugin_cache/vst3.json`。如路径不同，请用 `--cache <file>` 指定。

四种结论：

- `listed` — 在 `/plugins` 中找到（退出码 `0`）
- `needs-scan` — 缓存里是 `scan_state: "new"`；请在 LUNA 的设置 → Plug-Ins 中打开 VST3 并扫描（退出码 `1`）
- `scanned-but-not-listed` — 缓存里是 `scan_state: "scanned"` 但 `/plugins` 中没有；可能被 LUNA 拒绝，请查看 LUNA 日志（退出码 `1`）
- `not-found` — `/plugins` 和缓存中均无匹配（退出码 `1`）

示例：

```sh
luna-tools plugins "My Plugin"
```

### `luna-tools devices`

只读列出已连接的音频驱动（`/drivers`）和设备输出（`/devices/<id>/outputs`），包含声道格式（`mono`/`stereo`）、`in_use` 和 `IOType`。

### `luna-tools render`

新建一个临时测试工程（`LunaToolsScratch-<时间戳>-<随机后缀>`），把 WAV 导入立体声音频轨，按顺序插上指定的插件，导出主总线为 WAV，打印文件大小、长度和峰值 dBFS，然后收拾掉该工程。

```sh
luna-tools render --wav in.wav --out out.wav --insert com.example.vst3.0123456789abcdef0123456789abcdef
```

选项：

- `--wav <in.wav>` — 输入 WAV 文件（必填）
- `--out <out.wav>` — 输出 WAV 文件（必填；不可已存在）
- `--insert <pluginId>` — 要插入的插件 ID（可重复，按顺序插入）
- `--realtime` — 实时导出（会从监听输出出声）
- `--seconds <N>` — 导出长度（秒，默认取输入 WAV 长度）
- `--plugin-timeout <N>` — 等插件加载的上限（秒，所有插件合计，默认 `60`）
- `--settle <N>` — 导出前等待秒数（默认 `2`）
- `--keep` — 保留临时工程，不关闭不删除
- `--scratch-dir <dir>` — 临时工程目录（默认系统临时目录下的 `luna-tools-scratch`）。`render` 和 `clean` 会先建好它（不存在时），然后一律用它的真实路径（解析掉链接）：交给 LUNA 的是这个路径，核对 LUNA 回答时比较的也是这个路径。

`--seconds`、`--plugin-timeout` 和 `--settle` 最大为 `86400`（一天）。导出超过「两倍长度加 60 秒」还没完成，就会被中止。

插件一律用默认设置：`render` 目前还不能设插件参数。

在新建任何东西之前，`render` 会先往 stderr 打一行：临时工程的名字、package UID、scratch 目录，以及万一中途中断时该用的 `clean` 命令。

安全保障：

- 如果 LUNA 里开着别的工程，直接拒绝运行。工具按「`new_session` 会关掉当前开着的工程」来防（这一点未验证，见 [FACTS 第 12 条](docs/FACTS.md)）。加载临时工程之前会再查一次，因为按 SDK 的说法，加载也会关掉开着的工程。正好在那一刻打开的工程仍可能被关掉，所以 `render` 运行期间请不要操作 LUNA。
- 只操作自己新建的临时工程。存盘、关闭、删除之前，都会同时核对 package UID 和名字。LUNA 还没报告新工程属于哪个包时，改用 LUNA 给这个工程本身的 UID 来核对。
- 关闭工程、删除工程库条目、删除文件夹之前过的是同一道核对，因为 `delete_session` 成功时 LUNA 自己就可能把文件夹删掉（[FACTS 第 7 条](docs/FACTS.md)）：名字严格符合 `render` 生成的格式；LUNA 报告的路径正好是 `<scratch 目录>/<名字>/<名字>.luna`（开着的工程也可以是 `<scratch 目录>/<名字>`），Windows 上比较时不分大小写、两种斜杠都认；磁盘上的 `<scratch 目录>/<名字>` 如果存在，必须是真正的目录（不是符号链接或联接），且真实路径的父目录就是 scratch 目录。有一项不满足就什么都不关、不删，只报告。
- 只有当 LUNA 里没有别的同名工程库条目或开着的同名工程时（Windows 和 macOS 上名字比较不分大小写），才删除工程库条目。如果 LUNA 返回的匹配结果已满一页，或者有开着的工程读不到名字（包括 LUNA 只以「焦点工程」报告的开着的工程），都按「名字还在用」处理。询问 LUNA 时连接断了，就不再删任何东西（退出码 `3`）。
- 导出前，LUNA 必须报告每个指定的插件都已加载、处于开启状态，且没有错误或授权错误，否则什么都不导出。
- 开始时和临导出前各检查一次 `--out` 处有没有文件，有就什么都不导出。
- 只中止自己启动的那次导出。`/renders` 是整个 LUNA 共用的，别人启动的导出一律不碰。
- 导出成功、失败、收到 `SIGINT` / `SIGTERM` 之后都会收拾（关闭并删除临时工程），除非加了 `--keep`。第一次收到 `SIGINT` / `SIGTERM` 时，任何正在等 LUNA 的步骤（包括连接本身）都会立刻停下，先执行收拾，然后以 `130` / `143` 退出；第二次收到信号则立即退出。如果与 LUNA 的连接断了，输出里仍会写明可能留下的是哪个工程，退出码为 `3`。
- 加了 `--exit-with-stdin` 时，启动 `luna-tools` 的程序关闭它的标准输入、退出或被结束，都会同样收拾。Windows 上的程序需要这个选项，因为那里没法发 `SIGINT`。例外：Windows 上的 Node.js 程序不管怎么结束，都会把 `luna-tools` 直接杀掉，来不及收拾，除非启动时加了 `detached: true`（[详见](docs/JSON.md#stopping-a-run)）。
- 被强制结束（`kill -9`、在 Windows 上结束进程、断电）时无法收拾，临时工程会留在 LUNA 里开着。请运行 `luna-tools clean` 收拾。
- 兼容 Windows 上 LUNA 3.1.3 的已知问题：`delete_session` 有时返回 `device.database_error`（见 [FACTS 第 7 条](docs/FACTS.md)），但工程库里的记录实际已被移除；只有当留下的文件夹仍能通过上面的核对、且 LUNA 里没有别的同名条目或开着的同名工程时，才会删除它。
- 核对不了的东西一律不删：如果工程库里查不到该临时工程的条目（package UID 和名字都对得上的那条），就不发 `delete_session`，文件夹也原样保留。工程照样会被关闭，输出写明「没找到工程库条目，所以什么都没删」，并给出该运行的 `clean` 命令（`--json` 中为 `cleanup.deleted: false`、`cleanup.reason: "not_listed"`）。因为留下了东西，退出码是 `1`。

### `luna-tools clean [--scratch-dir <dir>]`

找出直接位于 scratch 目录里的遗留临时工程（工程库条目及磁盘上的同名文件夹）并逐个删除。它关闭或删除的每一样东西，都要通过和 `render` 相同的核对（见上面 `render` 的安全保障）。

临时工程用完即弃。不要在里面保存作品，也不要在 LUNA 里给它改名：工程库条目只能按名字查，改过名的临时工程，它的文件夹以后可能被 `clean` 当成遗留物删掉。

- 开着的工程，只有同时满足下面几条，才算本工具的临时工程：名字严格符合 `render` 生成的格式（`LunaToolsScratch-<UTC 时间戳>-<4 位十六进制>`），**并且**它的包文件夹正是直接位于 scratch 目录里的同名目录，并且这个文件夹（如果存在）是真正的目录，不是链接或联接。这样的工程（比如被强制结束的 `render` 留下的）会先存盘、关闭，再删除。
- 如果 LUNA 里开着别的工程（包括只有名字相符或只有路径相符的工程），`clean` 只报告，不修改也不删除任何东西。
- 工程库条目只有在名字严格符合上述格式、且路径正好是 `<scratch 目录>/<名字>/<名字>.luna` 时才会删除。scratch 目录里只是看起来像的条目（名字只是以 `LunaToolsScratch-` 开头、或者文件夹多嵌套了一层）不会动，只报告。
- 工程的文件夹只在它的工程库条目已经没了之后才处理。`delete_session` 成功时 LUNA 通常自己就把文件夹删了；如果文件夹还在（遇到 `device.database_error` 时），`clean` 会在通过同一道核对后删掉它。如果删条目失败，文件夹保留，并报告失败（退出码 `1`）。如果 `clean` 关掉的某个开着的临时工程在工程库里查不到条目，它的任何东西都不删，并按失败报告（退出码 `1`）。「Removed folders」只列出 `clean` 自己删掉的文件夹。
- 磁盘上没有工程库条目的文件夹，只有同时满足下面两条才会删：LUNA 里（工程库或开着的工程）没有任何同名的（Windows 和 macOS 上不分大小写；匹配结果满一页、或者有开着的工程读不到名字时，都按「还在用」处理）；名字严格符合上述格式。只是以 `LunaToolsScratch-` 开头的文件夹、以及无法检查的文件夹（比如没有权限）不会动，只报告。
- 任何一步碰到与 LUNA 的连接断开，`clean` 立即停止，退出码 `3`。收到中断信号时立即停下（退出码 `130` / `143`），还在查找遗留物、或者在关闭或删除工程的过程中等 LUNA 回话时也一样。中断或断线之后不会再存盘、关闭、删除任何东西，即使 LUNA 关于它的回答已经回来了。（`render` 不同：中断之后仍会关闭并删除它自己的临时工程。）

## 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1` | 命令已执行，但结果表示失败（如插件不在列表里、开着别的工程、收拾失败） |
| `2` | 用法错误（包括选项的值为空、或看起来像另一个选项，以及输入 WAV 不存在或无法使用） |
| `3` | 连不上 LUNA、连接中途断了，或 SDK 缺失、无法加载；具体是哪一种看[错误代码](docs/JSON.md#error-codes) |
| `4` | 标准输入结束，且加了 `--exit-with-stdin`（收拾之后） |
| `130` | 被 `SIGINT` 打断（收拾之后） |
| `143` | 被 `SIGTERM` 打断（收拾之后） |

## 测试

不需要 SDK 的测试直接运行：

```sh
node --test
```

它们覆盖参数解析、WAV 读取、路径与删除的安全逻辑（含符号链接，以及 Windows 上的联接）、退出码、JSON 输出和错误代码、信号处理，以及 `render` 和 `clean` 对一个内存里的 LUNA 替身的行为。

设置 `LUNA_SDK` 后会额外运行基于内置假 LUNA WebSocket 服务器的集成测试（这个假服务器像真 LUNA 一样，新建工程时在磁盘上建出文件夹，`delete_session` 成功时再把它删掉；未设置时自动 skip）：

```sh
LUNA_SDK=/path/to/luna-sdk/dist node --test
```

## 更新记录

### 0.2.0

给调用 `luna-tools` 并读取 JSON 的程序：

- `--json` 在任何情况下都输出一个对象，带 `outputVersion` 和 `versions`，所有命令的错误都放在 `error` 里。[错误代码](docs/JSON.md#error-codes)是一份固定的清单；LUNA 自己的代码改放在 `error.rawCode`。顶层的 `code` 和 `message` 仍然保留。
- `render` 报告 `inserts`、`engine`（导出前后的缓冲大小和采样率）、`render.nonFiniteSamples`、`cleanup.removed` 和 `cleanup.leftBehind`。`clean` 也报告 `leftBehind`。
- LUNA 没有回答的内容，`devices` 和 `status` 报告为 `null`，不再是空列表。
- `render` 会等所有插件加载好，上限由 `--plugin-timeout` 决定。`plugin_load_failed` 和 `plugin_load_timeout` 取代了 `plugin_gone`。
- `--exit-with-stdin`：调用它的程序退出时，停下并收拾（退出码 `4`）。

## 许可证

MIT — 见 [LICENSE](LICENSE)。
