# 安装与升级 v7.0.1

## 1. 放到 skills 目录

从 `pfzhang-toolkit` 的 `main` 分支获取 `skills/xmu-literature-downloader`。

| 环境 | 目标路径 |
|------|---------|
| Claude Code（用户级） | `~/.claude/skills/xmu-literature-downloader/` |
| WorkBuddy（用户级） | `~/.workbuddy/skills/xmu-literature-downloader/` |
| WorkBuddy（项目级） | `<项目根>/.workbuddy/skills/xmu-literature-downloader/` |

下面以 Claude Code 为例。在检出的仓库根目录运行。升级会保留安装目录中已有的 `manual_download.tsv`，首次安装时会复制示例清单。

```bash
source_dir="$PWD/skills/xmu-literature-downloader"
install_dir="$HOME/.claude/skills/xmu-literature-downloader"
mkdir -p "$install_dir"
rsync -a --exclude='/manual_download.tsv' "$source_dir/" "$install_dir/"
if [ ! -e "$install_dir/manual_download.tsv" ]; then
    cp "$source_dir/manual_download.tsv" "$install_dir/"
fi
cd "$install_dir"
```

如果使用解压后的发行包，把 `source_dir` 设为包含 `SKILL.md` 的目录。

## 2. 安装依赖

准备 Node.js 22+、Python 3.9+ 和 Microsoft Edge 或 Chrome。在 skill 安装目录运行以下命令。

```bash
npm ci
python3 -m pip install -r requirements.txt
```

之后用同一个 Python 解释器运行自检和下载脚本。

## 3. 启动并自检

1. 升级时，先在运行旧 CDP 代理的终端按 `Ctrl+C` 退出。
2. 在终端运行 `bash scripts/start_cdp.sh` 启动 Edge 和新版代理。也可以使用已开启远程调试的 Chrome。
3. 在浏览器打开 `https://webvpn.xmu.edu.cn/` 并登录，页面出现「欢迎您」后继续。
4. 另开一个终端，在 skill 目录运行 `python3 scripts/preflight.py --probe`。使用智能网关时可加 `--check-libproxy` 检查登录态。

新版代理在 `/health` 中返回 `scienceDirectGuard: "request-stage"`。前置自检要求该标记，以确认自动化标签页已支持请求拦截。

## 4. 批量下载

清单用 TSV 格式，每行填写 `filename` 以及 `doi` 或 `url`，可加 `title` 用于校验。可参考随附的 `manual_download.tsv`。

```bash
python3 batch_download.py --tsv list.tsv --out ./pdfs --workers 3
python3 batch_download.py --tsv list.tsv --out ./pdfs --retry-manual
```

- ScienceDirect 文献写入 `<out>/sciencedirect_manual.tsv`，供用户在浏览器中手动下载。自动化标签页在请求发出前拦截 `sciencedirect.com` 和 `sciencedirectassets.com`，包括 DOI 和 PDF 请求的重定向。
- 遇到出版商验证页时，从首次导航到该页起每篇最多导航 3 次。`--max-nav` 和 `XMU_MAX_NAV_PER_ITEM` 接受 1–3。验证未通过的文献写入 `<out>/.xmu_manual_pending.json`，重跑时默认跳过，也可以用 `--retry-manual` 重试。
- 同一进程每滚动小时最多启动 50 篇，启动间隔至少 72 秒。`--rate-per-hour` 和 `XMU_RATE_PER_HOUR` 接受 1–50。

退出码 `0` 表示自动流程完成，仍可查看 ScienceDirect 手动清单。`1` 表示环境或输入文件问题，`2` 表示命令行参数无效或有下载失败，`4` 表示有因验证或限流而待人工处理的条目。

## 许可

本 skill 使用用户本人已获授权的机构访问。许可见 [LICENSE](LICENSE)。
