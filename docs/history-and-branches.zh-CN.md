# 分支与历史维护

## 阅读主线

本分支从上游 `v1.0.0 / 3e6e357` 分出。`af63eed` 将 29 个旧主线提交合回发布线，与第一父提交的文件树相同。这解释了完整日志中的相似标题。用 `git log --first-parent --oneline main` 看发布主线，用 `git show <SHA>` 追踪实现。另一个例外是 1.2.6 的工作区快照 `bb80da1`，其中的多项改动一同进入 1.2.8。后续修订使用独立提交。

## 已关闭的开发线

2026-11-16 清理旧开发分支时，已合入主线的内容经祖先或补丁等价检查后移除引用。2026-11-27 核对时，`origin` 只保留 `main`，PR #1–#36 均已关闭。#2 为未合并草稿，#19 经 #15、#21 经 #20 合入。需要旧 PR 的代码时，可用 `git fetch origin pull/<编号>/head`，然后查看 `FETCH_HEAD`。检查当前远端请运行 `git ls-remote --heads origin`。[历史 PR 列表](https://github.com/sonwe1e/EdgeTerm/pulls?q=is%3Apr+is%3Aclosed)

下表是 2026-11-27 删除本机归档引用前的快照，供恢复和比较。

| 归档分支（`archive/` 下） | tip | 历史用途 |
| --- | --- | --- |
| `2026-10-23/flow181` | `cec0f9e6` | 19 个补丁在主线上等价，tip 文件树与 `bf5f6d8` 相同 |
| `2026-10-23/by-feature` | `c588c739` | 重拆线，tip 文件树与主线 `c2f6d51` 相同，中间提交不同 |
| `2026-10-23/pre-resplit` | `7f670bd3` | 重拆前的工作区快照，保留了旧计划与少数零散差异 |
| `2026-11-16/rewrite-by-feature` | `f73bad9e` | by-feature 的祖先，tip 文件树与主线 `5f1d540` 相同 |
| `2026-11-16/cold-history-agent-stability` | `c136a842` | 未合入的 PR #2，冷历史修复后来独立进入主线 |
| `2026-11-16/gpui-rewrite` | `c48a98d0` | GPUI 实验，当时与上游实验分支 tip 相同 |
| `2026-11-16/spike-p2p-term` | `9236632c` | P2P 实验，当时与上游实验分支 tip 相同 |

七个引用已做过恢复校验。本机备份位于 `.tmp/records/archive-branches-20261127/edgeTerm-archive-20261127.bundle`，8,920,323 字节，SHA-256 为 `0cf282ed2fcb0540a2d8e65213a852b4897eab5b43b6624150309832e5f80f7d`。所需基线为 `033c6dfe`、`3e6e3573`、`392718ed`、`492680bf`。该文件位于 Git 忽略的目录，清理前应另存。以下命令从仓库根目录执行，仅取回需要查看的一个 tip。

```powershell
$archiveBundle = '.tmp/records/archive-branches-20261127/edgeTerm-archive-20261127.bundle'
git bundle verify $archiveBundle
git bundle list-heads $archiveBundle
git fetch $archiveBundle refs/heads/archive/2026-11-16/gpui-rewrite
git show --stat FETCH_HEAD
```

## 后续维护

1. 在当前开发基线上建立短期分支。公开的主线、标签和安装包保留原貌，修订随新提交或新版本交付。
2. 清理分支前检查 `git worktree list`、`git merge-base --is-ancestor <tip> main` 和 `git cherry main <branch>`。补丁等价只说明改动对应，仍需检查独有提交和最终文件树。
3. 将值得保留的独有 tip 归入带日期的 `archive/`，记录来源及恢复方式。清理远端前重新检查 tip、开放 PR、使用方和备份位置。实验分支独立保留，移植到主线的功能单独评审。
4. 发布和移植分别登记在[发布索引](releases.zh-CN.md)和[上游移植记录](upstream-ports.zh-CN.md)。
