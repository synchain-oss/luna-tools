# 仓库规则

- 公开仓：入库文件、提交信息里不得出现个人邮箱、本机路径（盘符路径、用户目录）、用户名、机器名、本机装了哪些插件或声卡、私有仓库名。
- 提交身份只有 `DLsnows <noreply@synchain.ca>`，`git commit -s`，不加任何 AI 协作署名。
- 语言：`README.md` 英文，`README.zh-CN.md` 是它的全量中文镜像（两份同改）；`docs/`、代码注释、程序输出英文。
- 工具只碰自己建的临时工程；不改 LUNA 的设置；新建工程前确认没有别的工程开着。
- `docs/FACTS.md` 每条要写验证时的 LUNA 版本和平台；没验证过的写明未验证。
- 不把 SDK 或 SDK 的文档、代码放进仓库。
- 标签：只用 `.github/labels.json` 里登记的，判据见[组织标签标准](https://github.com/synchain-oss/ci-workflows/blob/main/labels/README.md)。agent 开 issue 时直接打恰好一个 `type/` 和一个 `prio/`，不打 `status/needs-triage`；评审里留到以后做的意见另加 `source/review`。PR 同样各打一个 `type/` 和 `prio/`，有关联 issue 时沿用它的。
