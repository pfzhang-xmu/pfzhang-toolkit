---
name: xmu-literature-downloader
description: Use this skill when the user wants to download academic PDFs through their own signed-in Xiamen University Library, WebVPN, CAS SSO, or Edge/Chrome browser session. It accepts a DOI list or a TSV of paper URLs, validates downloaded PDFs, and lists ScienceDirect papers for manual download. Trigger on requests like "用厦大图书馆下载文献", "批量下载论文PDF", "WebVPN下载", or "通过机构访问下载期刊论文".
metadata:
  version: "7.0.1"
  compatibility: Requires Microsoft Edge (or Chrome) with remote debugging, Node.js 22+, Python 3.9+, and XMU WebVPN access. Uses only user-authorized institutional access. Tested on macOS + Edge 149.
---

# XMU Literature Downloader

通过用户已登录的厦大图书馆或出版社浏览器会话下载论文 PDF。安装和升级见 [INSTALL.md](INSTALL.md)。

> **ScienceDirect 文献交由用户手动下载**。其他出版社遇到验证页后，每篇最多导航 3 次。每个进程每滚动小时最多启动 50 篇。

## 架构概览

```
batch_download.py ──HTTP──▶ CDP Proxy (:3456) ──WebSocket──▶ Edge (:9223)
     │                            │                              │
     │  DOI → 落地页解析          │  连接池复用                   │  已登录 WebVPN
     │  多路线降级链               │  持久 WS 连接                │  机构 IP
     │  页面内 JS fetch 取字节     │  端口自动探测                 │
     │  PDF 真实性校验            │                              │
     ▼                            ▼                              ▼
  pdfs/                    每个 tab 一个 WS               publisher sites
```

下载使用浏览器中已登录的机构会话。登录和交互验证由用户在浏览器中完成。

### v4 通用化（2026-10-21 晚）

早期版本只支持 4 家出版社（ACS / Wiley / RSC / Elsevier），因为 `resolve_publisher_url()` 靠
**DOI 前缀硬编码** URL 规则。v4 改为「**DOI → 浏览器解析真实落地页 → 落地页上找 PDF**」的
通用路线，PDF 直链规则降级为兜底。下表对应 v4 验证的 13 篇样本。

| 出版社 | 走通的路线 | 关键点 |
|--------|-----------|--------|
| ACS | 落地页 / PDF直链 | 落地页 `article-pdf` 链接 |
| Wiley | 落地页 / PDF直链 | `advanced.onlinelibrary.wiley.com` 子域 |
| RSC | 落地页 | 落地页同时挂主文与 SI，**必须排除 SI** |
| ~~Elsevier~~ | ~~落地页(libproxy)~~ | **⛔ v7 起不自动下载**，转手动清单（历史方案见坑 8） |
| Science (AAAS) | 落地页 | `/doi/pdf/{DOI}?download=true` |
| Sci Reports | 落地页 | `citation_pdf_url` meta |
| Springer Link | 落地页 | `/content/pdf/{DOI}.pdf` |
| MDPI | 落地页 | 路径末段就是 `/pdf` |
| Frontiers | 落地页 | `/articles/{DOI}/pdf` |
| Taylor & Francis | 落地页 | `/doi/pdf/{DOI}` |
| Springer Link（The European Physical Journal C） | 落地页 | `/content/pdf/{DOI}.pdf` |
| OUP | 落地页 | `/article-pdf/...` |
| IEEE | **IEEE-stampPDF** | PDF 藏在 stamp 包装页的 iframe 里 |

---

## 批量下载规则（v7.0.1，2026-12-07）

> **这一节是硬性规定，任何批量下载任务都必须按顺序执行，不得跳过、不得自行变通。**
> 违反其中任何一条都可能导致机构收到出版商警告。

### 规定 1：先向用户说明 ScienceDirect 的风险，再拆清单

**接到批量下载任务的第一件事**（在跑任何命令、包括 preflight 之前），必须向用户明确说明：

> ⚠️ ScienceDirect 会监测自动化下载程序，并可能就此向厦门大学图书馆/机构发出警告。
> 因此本次任务中**属于 ScienceDirect 的文献不会自动下载**，我会把它们单独列出来交给你手动下载。

然后**把清单里属于 ScienceDirect 的文献单独拆出来交给用户**：

- `url` 含 `sciencedirect.com` 或 `sciencedirectassets.com` 时，直接转入手动清单。若 `url` 为空或仅指向 DOI 解析器，前缀为 `10.1016/` 的 DOI 也直接分流。
- 自动化标签页在请求发出前拦截 `sciencedirect.com` 和 `sciencedirectassets.com`，包括 DOI、文章页和 PDF 请求的重定向。运行中识别的条目转入同一份手动清单。
- 脚本写出 `<out>/sciencedirect_manual.tsv`（含 `filename / manual_url / doi / title / journal / year / note`）并逐条打印。把清单交给用户在普通浏览器标签页中手动下载。
- 清单阶段识别的条目直接分流。运行中识别的条目可能已访问 DOI 解析器或其他来源页面，发往 ScienceDirect 的请求会在浏览器发出前被拦截。
- 下载、自检和辅助下载脚本要求支持请求拦截的 CDP 代理。升级时请先退出仍在运行的旧代理，再运行 `scripts/start_cdp.sh`。`--check-libproxy` 只检查网关登录态。

### 规定 2：其他出版社撞 Cloudflare/人机验证、用户没点时 —— 最多 3 次访问

- 非 ScienceDirect 出版社撞到验证页时，仍会把标签页切到前台等用户手动点击
  （首次 `XMU_MANUAL_VERIFY_TIMEOUT=180s`，之后 `XMU_MANUAL_VERIFY_RETRY_TIMEOUT=60s`）。
- 用户未完成验证时，可以在预算内换路线。从首次遇到验证页的导航算起，单篇最多 3 次。`--max-nav` 和 `XMU_MAX_NAV_PER_ITEM` 接受 1–3，超出范围时脚本在联网前退出。
  这条对 **Elsevier（cell.com 等非 SD 站点）与 ACS** 尤其重要 —— 反复加载只会加重风控。
- 「验证未通过」的条目状态记为 `manual`，并写入 `<out>/.xmu_manual_pending.json`：
  **下次重跑默认跳过，不再访问**；只有用户明确要求时才加 `--retry-manual` 重试。
- 硬限流（429 / Too Many Requests / Request Rejected）无法靠点击解决 → 该篇立即停止。

### 规定 3：其余期刊正常自动下载时，必须限速 ≤50 篇/小时

- 同一进程的线程共用一个限速器。两次启动之间至少间隔 72 秒，滚动一小时最多启动 50 篇，到上限后等待窗口释放。
- 计数单位是进入自动处理的文献。「已存在且有效」的跳过条目和清单阶段分流的条目不占额度。
- `--rate-per-hour` 和 `XMU_RATE_PER_HOUR` 接受 1–50，超出范围时脚本在联网前退出。

### 规定 4：汇报口径

任务结束时必须向用户报告：
1. ScienceDirect 手动清单的路径与篇数（逐条列出）；
2. 自动下载成功 / 跳过 / 失败 / 待人工的篇数；
3. 限速实际发起次数；
4. 待人工条目（`manual`）的原因，以及「重跑默认跳过、加 `--retry-manual` 才重试」这一事实。

---

## ⛔ 下载前必读（务必按序执行，不要跳过）

> 这一节是 2026-10-21 实测复盘后新增的。跳过它会白跑一整轮下载。

### 步骤 0：先提醒用户登录 WebVPN（**必须主动提醒，不能等用户自己发现**）

在开始下载前，**主动告知用户**：

> 请先在 Edge 中打开 <https://webvpn.xmu.edu.cn/> 并登录（学号 + VPN 密码）。
> 登录成功的标志是页面出现「XXX 欢迎您」字样。
> 我会先跑一次自检确认登录态再开始下载。

**为什么必须提醒**：WebVPN 未登录时，页面停在 `/login`，所有出版社拿到的都是 HTML 错误页而不是 PDF。
本 skill 早期版本不提醒，用户是在"图书馆网站自己打开了但没登录"的情况下自行发现的 —— 这类静默失败最浪费时间。

### 步骤 1：跑前置自检

```bash
python3 ~/.claude/skills/xmu-literature-downloader/scripts/preflight.py --probe
# 需要走 libproxy 网关的出版社时再加：--check-libproxy
```

自检 4 项（任一不过就别下载）：

| # | 检查项 | 通过判据 | 不通过怎么办 |
|---|--------|---------|-------------|
| 1 | CDP 代理 :3456 | `/health` 返回 `ok: true` 和 `scienceDirectGuard: "request-stage"` | 退出旧代理后运行 `bash scripts/start_cdp.sh` |
| 2 | Edge CDP 端口 | `:9223/json/version` 返回含 `webSocketDebuggerUrl` | `bash scripts/start_cdp.sh` |
| 3 | WebVPN 登录态 | 页面文本含「欢迎您」且 URL 不含 `/login` | **提示用户手动登录** |
| 4 | 出版商授权 | 探针取到 `%PDF-` 魔数（用 ACS 文章做探针） | 重新登录 WebVPN，或改用 `--no-probe` 延后判定 |

第 5 项（`--check-libproxy`，选检）只看 libproxy 网关登录态，**不再探测 ScienceDirect**。

退出码 `0` = 全部就绪；`1` = 有阻塞项，**按提示处理完再重跑**。

### 步骤 2：执行下载

```bash
python3 ~/.claude/skills/xmu-literature-downloader/batch_download.py --limit 0 --workers 3
# 默认已限速 50 篇/小时；不要为了赶进度调大 --rate-per-hour
```

脚本启动时会**先打印 ScienceDirect 风险说明并拆分清单**，把需手动下载的条目写进
`<out>/sciencedirect_manual.tsv` 并逐条列出 —— **必须把这个清单原样转达给用户**。

### 登录到底提供了什么？（实测结论）

**答：登录是必要的准备条件，但授权机制是 IP-based 而非 cookie-based。**

实测证据：用 CDP `Target.createBrowserContext` 创建一个**零 cookie** 的隔离上下文，重新请求 ACS / Wiley / RSC 的 PDF，
仍全部返回 200 + 完整 PDF（6.3 MB / 6.0 MB / 6.1 MB），且 ACS PDF 请求的 `Cookie` 头为空。

结论拆成两层：
- **必须登录** —— 登录建立了通往机构资源的授权通道（`wengine_vpn_ticket` cookie + heartbeat + 校园网出口 IP）。
  退出登录后浏览器不再走机构出口，出版社看到的是校外 IP，直接给付费墙。
- **不必带 cookie** —— 出版社侧只认出口 IP，所以即使清了 cookie 也能拿到全文。
- **ScienceDirect 例外** —— 直连会被 Cloudflare 机器人校验拦住；历史上曾用 libproxy 智能网关攻克（坑 8），
  但 **v7 起 ScienceDirect 一律不自动下载**，改为拆分清单交用户手动处理。

---

## 六大实测坑位（复盘新增，每条都真实踩过）

### 坑 1：`http_proxy` 劫持本机请求 → 误判"代理没启动"

**现象**：`curl http://127.0.0.1:3456/health` 返回
`upstream connect failed: Connection refused (os error 61)`，明明代理进程活着。

**根因**：WorkBuddy / Clash / 公司 VPN 会注入 `http_proxy=http://127.0.0.1:55785`，
它把对 `127.0.0.1` 的请求也劫持转发，导致本机 CDP 代理的请求走不通。

**解法（三层）**：
```python
# 1) 必须在 import requests 之前清掉环境变量
for _v in ("http_proxy","https_proxy","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","all_proxy"):
    os.environ.pop(_v, None)
os.environ["NO_PROXY"] = "localhost,127.0.0.1,::1"
os.environ["no_proxy"]  = "localhost,127.0.0.1,::1"

# 2) 用 trust_env=False 的 session 双保险
s = requests.Session(); s.trust_env = False

# 3) 命令行 curl 必须加 --noproxy '*'
curl -s --noproxy '*' http://127.0.0.1:3456/health
```

**副作用注意**：沙箱内 `lsof -ti :3456` 看不到宿主进程（返回空），会进一步加深误判。
**不要**因为 `lsof` 看不到就断定代理没起 —— 用 `curl --noproxy '*'` 探活才准。

### 坑 2：CDP 端口错配 9222 vs 9223 → 代理"活着但连不上"

**现象**：9222 端口在监听，但 `/json/version` 返回 **404**（不是 CDP 端点）；9223 才返回 200。

**根因**：`start_cdp.sh` 把 Edge 起在 9223，`cdp_proxy.mjs` 默认连 9222，两边没对齐。
9222 常常被别的进程占着，看起来"端口通了"其实根本不是 CDP。

**解法（已内置）**：
- `cdp_proxy.mjs` 启动时依次探测 `CDP_BROWSER_PORT` → 9223 → 9222，
  命中含 `webSocketDebuggerUrl` 的那个端口，并在日志打印 `[cdp-proxy] 浏览器 CDP 端口自动探测命中: 9223`
- `start_cdp.sh` 补上了 `export CDP_BROWSER_PORT=$CDP_PORT`（之前只是 shell 局部变量，子进程读不到）

**排查口诀**：端口在监听 ≠ 端口可用。一定要看 `/json/version` 的 JSON 体。

### 坑 3：重复启动代理 → EADDRINUSE 直接崩

**现象**：`Error: listen EADDRINUSE: address already in use :::3456`

**解法**：`start_cdp.sh` 现在会先探活，已健康则**直接复用并退出**，不重复启动。
手工重启时先 `kill $(lsof -ti :3456)`。

### 坑 4：后台进程随 shell 退出被回收

**现象**：`nohup node cdp_proxy.mjs &` 起的代理，下一条命令就没了。

**根因**：非交互 shell 退出时回收子进程；`nohup`/`setsid` 也挡不住宿主的进程组清理。

**解法**：用工具的后台任务机制启动（`run_in_background=true`），别用 `&`。

### 坑 5：`~/Downloads` 文件监控的并发竞态

**现象**：多线程同时下载时，A 线程会把 B 线程刚下载的文件当成自己的搬走。

**解法**：**已废弃文件监控路径**。现在统一走「页面内 fetch 取字节」——
在页面上下文中 `fetch(url, {credentials:'include'})` → `arrayBuffer()` → 存 `window.__xmuPDFBytes` →
分块 base64 经 CDP 传回 Python。全程不碰文件系统，无竞态。

### 坑 6：下到 HTML 却当成 PDF

**现象**：文件名叫 `xxx.pdf`，实际是出版商的错误页 / 付费墙 HTML。

**解法**：`validate_pdf()` 四重校验，任一不过就判定失败并自动重试：
1. `len(data) >= 2048`
2. 魔数 `data.startswith(b"%PDF-")`
3. 尾标 `b"%%EOF" in data[-4096:]`（检测截断）
4. PyMuPDF 解析页数 + 首页文本命中 TSV `title` 的关键词（防下错文章）

**同时**：已存在但校验不通过的文件会被**重新下载**，而不是被静默跳过。

### 坑 7：`str.format()` 撞上 JS 花括号

**现象**：所有文章统一报
`ValueError: unexpected '{' in field name`，一个都下不下来。

**根因**：用 `CHUNK_JS.format(start=..., end=...)` 注入参数，
但 `CHUNK_JS` 是 JS 代码，里面全是 `{ }`（`() => { ... }`），
Python 的 `str.format()` 把 `=> {` 当成替换字段的开头，直接抛 `ValueError`。

**解法**：JS 模板**不要用 `.format()`**。改用显式占位符做字面替换：
```python
CHUNK_JS = """(() => {
    const bytes = window.__xmuPDFBytes.slice(__START__, __END__);
    ...
})()"""

def _chunk_js(start: int, end: int) -> str:
    return CHUNK_JS.replace("__START__", str(start)).replace("__END__", str(end))
```

**教训**：这坑在 v2 重写时是**真实发生**的 —— 改完代码必须真跑一遍才算验证过。
"逻辑看着对"不等于"跑得通"。

### 坑 8：ScienceDirect 返回验证页

早期版本测试 ScienceDirect 时，PDF 请求有时以 `200` 返回 Cloudflare 的 HTML 验证页。v3–v6 的历史样本包含使用厦大智能网关保存的 PDF。

从 v7 起，ScienceDirect 文献由用户在浏览器中通过 `<out>/sciencedirect_manual.tsv` 的链接手动下载。其他出版社仍可通过智能网关使用机构授权。

---

### 坑 9：JS 正则字面量里的 `/` 未转义 —— 整段 FETCH_JS 静默失效

**现象**：v4 改用「落地页上找 PDF 链接」路线后，**所有落地页路线全部失败**，
只有走 PDF 直链的（ACS/Wiley/RSC）能成功。报错是 `no-pdf-bytes`，看不出任何语法问题。

**根因**：`PDF_LINK_RE` 里写的是未转义的 `/`：

```javascript
const PDFRE = /(\.pdf(\?|$|/)|\/pdf\b|...)/i;
//                    ↑ 这个 / 提前结束了正则字面量
```

JS 解析器在第一个未转义的 `/` 处结束正则字面量，后面的 `/i` 被当成除法运算符 →
整段 FETCH_JS 抛 **SyntaxError** → 页面内 fetch 永远返回空。

**为什么极具迷惑性**：
- 只有走 `FETCH_JS` 的**落地页路线**会挂，走 `SELF_FETCH_JS`（无正则）的 **PDF 直链路线照常成功**
- 报错信息是业务层面的「没找到 PDF」，完全没有语法错误提示
- 极易误判成「这些出版社不给 PDF」或「页面没渲染完」

**修法**：正则字面量里每个 `/` 都写成 `\/`。

**防复发**：`batch_download.py` 启动时用 `node --check` 自动校验所有内嵌 JS 的语法
（`selfcheck_js()`），有错直接拒绝运行。这一个自检换来一整类静默失败的免疫。

---

### 坑 10：doi.org 跳转地址 ≠ 出版社落地页

**现象**：用 Crossref 拿到的 `URL` 字段当落地页，导航过去后页面 body 是空的，
收集不到任何 PDF 候选。

**根因**：Crossref 的 `URL` 几乎总是 `https://doi.org/{DOI}` —— 这是**跳转地址**。
即使浏览器会 302 过去，落地的出版社页面多为 SPA，在拿到最终 URL 前 body 还没渲染。

**修法**：`doi_landing_via_browser()` —— 在浏览器里导航 `https://doi.org/{DOI}`，
轮询 `location.href` 直到不再是 doi.org，拿到的就是出版社真实落地页：

```
10.3390/electronics14193892 → https://www.mdpi.com/2079-9292/14/19/3892
10.1016/j.apcatb.2024.124845 → https://www.sciencedirect.com/science/article/pii/S0926337324011597?via=ihub
10.1109/toh.2023.3269086     → https://ieeexplore.ieee.org/document/10109195
```

这一步是**通用化的关键** —— 不必为每家出版社硬编码文章页 URL 规则。

---

### 坑 11：落地页同时挂主文与补充材料 → 下到 SI 而不是主文

**现象**：RSC 那篇 EES 下到的是 **54 页的 Supporting Information**，而主文只有 12 页。
文件完全合法（魔数、尾标、页数都对），标题校验也过了 —— 但内容不是要的东西。

**根因**：RSC 落地页同时挂两个 PDF：
```
https://pubs.rsc.org/ee/article-pdf/17/12/4044/9092280/d3ee04338j.pdf   ← 主文
https://pubs.rsc.org/ee/article-supplement/807781/pdf/d3ee04338j2_suppl/ ← SI
```

**修法**（两道）：
1. `SI_MARK_RE` 排除含 `supplement|suppl|supporting|mmc\d|attachment` 的链接
2. 候选**主文优先排序** —— URL 含主文 DOI（`citation_doi` meta）��排前面

**教训**：PDF 校验通过 ≠ 内容正确。页数异常（54 vs 12）是个强信号，值得单独看。

**⚠️ 排除规则不能太宽**：OUP 的正常文章路径里就含 `Supplement_1`
（`/pch/article-pdf/29/Supplement_1/e32/.../pxae067.pdf`）—— 那是**增刊期号**，
不是补充材料。按裸 `supplement` 匹配会把主文一起误杀（实测 OUP 因此全败）。

最终规则只匹配**表示补充材料文件的特征**：
`article-supplement | _suppl | suppl/ | downloadSupplement | supporting-info | mmc\d | attachment | /esi/ | si.pdf | -sup-N`

---

### 坑 12：libproxy 会话是浏览器级共享状态 —— 并发访问会触发认证风暴

**现象**：4 线程并发跑 13 篇，OUP 和 EPJC 样本随机失败，错误页是
「账号登录 / 企业微信扫码登录 / 严禁在本互联网非涉密平台传输…」—— 厦大统一认证页。
**单线程重跑同一批立刻全过**，且 ACS 等非 libproxy 路线完全正常。

**根因**：`libproxy.xmu.edu.cn/go?url=` 的会话（cookie + CAS 单点登录）是**整个浏览器共享**的。
多个标签页同时走网关 → 触发 CAS 重定向风暴 → 部分请求被甩到登录页。

**修法**：libproxy 路线用**全局锁串行化**（`_libproxy_lock`）。非 libproxy 路线仍可并发。

**顺带**：`libproxy` 本身也会话过期，表现为所有出版社一起失败 —— 此时需在浏览器
重新登录一次 `https://libproxy.xmu.edu.cn/`。

---

### 坑 13：正则双重转义 —— `\\b` 在 JS 里不是词边界

**现象**：SI 规则修好后，OUP 和 EPJC 样本均失败，报错是 `FETCH_JS → {}`（空对象）。

**根因**：用 Python 脚本做字符串替换时，把 `\\b` 写成了 `\\\\b`，
Python 字符串里输出的是 `\\b` —— **JS 正则里 `\\b` 匹配的是「字面反斜杠 + b」**，
不是词边界。更糟的是 `suppl\\/` 里的 `\\` 让正则提前闭合，
后面的 `|supporting-?info|mmc\\d/i` 全部变成语法错误 → 整段 JS 抛异常。

**关键点**：`node --check` 只做**静态语法检查，查不出双重转义**
（`\\b` 在语法上是合法的）。必须**真跑一遍**才能发现。

**修法**：`selfcheck_js()` 做成**两道**：
1. `node --check` —— 静态语法
2. 在 **mock DOM** 里用 node 真执行一遍，捕获运行时异常

第 2 道检查在本次直接抓出了 3 个真 bug（`\\b` / `suppl\\/` / `mmc\\d`），
全部是「静态检查通过但运行时炸」的典型。

---

### 坑 14：限流/机器人验证的处理策略（v7：SD 转手动 + 单篇 3 次上限 + 限速）

**v7 起的下载策略**

1. **ScienceDirect 不再自动下载**（`sciencedirect.com` / `sciencedirectassets.com`）
   - 清单级：`is_science_direct_row()` 拆出 → 写 `<out>/sciencedirect_manual.tsv` → 终端逐条列出 → 用户手动下载。
   - 运行级：CDP 在请求发出前拦截 ScienceDirect 导航、跳转和取 PDF 请求。脚本也在取字节前筛掉明确的 ScienceDirect 链接，并把需要手动下载的条目标记为 `sd_manual`。
   - `preflight.py` 也不再探测 ScienceDirect（旧版第 5 项会真实取一篇 SD 的 PDF）。
2. **其他出版社撞验证页**
   - 切前台等用户手动点（首次 180 s，之后 60 s）；
   - **用户没点 → 不终止，换下一条路线**，但该篇**累计不超过 3 次加载/导航**（`NavBudget`），
     到顶立即停止；撞过验证页的条目不再进入重试轮次。
   - 结果记为 `manual`，写入 `<out>/.xmu_manual_pending.json`；**重跑默认跳过**，`--retry-manual` 才重试。
3. **硬限流**（429 / Too Many Requests / Request Rejected / temporarily blocked）
   - 用户点不了 → 该篇立即停止（`manual`），不影响其余条目。
4. **限速**：匀速节流（篇间隔 ≥72 s）+ 滚动 1 小时窗口硬上限 50 篇（`RateLimiter`）。
5. 退出码：`0` = 全部成功；`1` = 环境问题；`2` = 有下载失败；`4` = 有条目待人工（含被 pending 跳过的）。

**设计取舍**：SD 一律不碰（风险最高、会被监测）；其他出版社给用户一个手动点验证的机会，
点不过最多再试两次就停，并且跨运行记住「这篇已经试过了」，避免反复打扰出版社。

**历史（v5/v6，已废弃）**：v5 对所有出版社整批熔断；v6 改为「仅 ScienceDirect 熔断 + 其他出版社等人工点击」。
v7 起 SD 直接不下载，因此熔断机制整体移除。

---

### 1. 浏览器
- macOS：Microsoft Edge 或 Google Chrome（Chromium 内核）
- 启动时加 `--remote-debugging-port=9223`，并同步设 `CDP_BROWSER_PORT=9223`（见 start_cdp.sh 和 cdp_proxy.mjs 说明）
- 使用持久化 profile：`--user-data-dir=$HOME/.xmu-literature-edge-profile`
- **不需要安装 Chrome**，Edge 完全够用

### 2. CDP 代理
- 位置：`~/.claude/skills/xmu-literature-downloader/scripts/cdp_proxy.mjs`
- 依赖：Node.js 22+, `ws` 包（仓库不分发 `node_modules/`，首次使用需 `npm install`）
- 启动：`node scripts/cdp_proxy.mjs`（监听 3456 端口，浏览器端口自动探测）

### 3. 认证
- 用户需登录 `https://webvpn.xmu.edu.cn/`（学号 + VPN 密码）—— **这一步必须由用户手动完成，skill 只能检测不能代劳**
- 首次使用需在 Edge 中手动登录一次，后续持久化 profile 保持登录状态
- 对于 Wiley：还需要通过 CARSI 做一次厦大 CAS 认证

### 4. Python
- Python 3.9+（注意：类型注解用 `Optional[X]` 不用 `X | None`，因为 macOS 自带 Python 3.9）
- 依赖：`requests`；PDF 校验建议装 `pymupdf`（可选，缺失时降级用 `pypdf`，再降级只做魔数+尾标校验）

---

## 各出版社下载方案

以下方案均基于 **WebVPN 已登录 + Edge 远程调试已开启** 的前提。

### ACS Publications (pubs.acs.org)

| 项目 | 说明 |
|------|------|
| **URL 模式** | `https://pubs.acs.org/doi/pdf/{DOI}`（去掉 `?download=true`） |
| **URL 修复** | 去掉 `?download=true` —— 我们走页面内 fetch，不需要触发浏览器下载 |
| **Cloudflare** | WebVPN 下不弹 CF 或秒过；裸 curl 访问会 403 "Just a moment..."（非付费墙） |
| **下载方式** | **页面内 JS fetch** — 落地页找 PDF 链接 → `fetch()` → base64 分块 |
| **速度** | ~8秒/篇（含页面加载等待） |
| **可靠性** | ~100%（实测 3 篇 JACS 全部成功） |

**易踩的坑**：
- ❌ 裸 curl 访问 pubs.acs.org → 403 + "Just a moment..."，这是 Cloudflare 挑战**不是**付费墙，别误判为"没权限"
- ❌ 依赖 `~/Downloads` 文件监控 → 多线程下会互相抢文件（见坑 5）
- ✅ 正确做法：导航到落地页 → 页面内 fetch PDF 字节 → 分块 base64 传回 → 校验落盘

### Wiley Online Library (onlinelibrary.wiley.com)

| 项目 | 说明 |
|------|------|
| **URL 模式** | `https://onlinelibrary.wiley.com/doi/pdfdirect/{DOI}` |
| **URL 修复** | `/doi/pdf/` → `/doi/pdfdirect/`（关键！原 `/doi/pdf/` 会返回 Error 页） |
| **Cloudflare** | 首次可能弹 CF，5-10 秒自解 |
| **下载方式** | **JS fetch** — 页面内联显示 PDF，通过 `fetch()` 获取字节 |
| **认证要求** | 需要 CARSI 机构登录（见下文"Wiley 认证流程"） |
| **速度** | ~5秒/篇（不含首次 CF 等待） |
| **可靠性** | ~100% |

**Wiley 认证流程**：
1. 导航到 `https://onlinelibrary.wiley.com/action/ssostart`
2. 等待 CF 自解 → 看到 "Institutional Login"
3. 选择 "China CERNET Federation (CARSI)"
4. 找到并点击 "Xiamen University"
5. 跳转到 `ids.xmu.edu.cn/authserver/login` — 输入学号和 VPN 密码
6. 完成后回到 Wiley 首页，显示 "Xiamen University" 即成功

**易踩的坑**：
- ❌ `/doi/pdf/` 返回 Error — 必须用 `/doi/pdfdirect/`
- ❌ 直接用 curl 下载 403 — 需要浏览器 session
- ❌ Wiley 新网站是 SPA — 文章摘要页没有静态 PDF 链接，不能爬页面
- ❌ `/doi/pdfdirect/` 也不支持直接下载（isDownload=false），需要 JS fetch
- ✅ 认证一次后 cookie 全局有效，所有 Wiley 论文都能下

### Elsevier / ScienceDirect (sciencedirect.com) —— ⛔ v7 起改为手动下载

| 项目 | 说明 |
|------|------|
| **自动化策略** | **不自动下载**。ScienceDirect 会监测自动化下载程序并可能向机构发出警告 |
| **清单级分流** | `is_science_direct_row()`：`url` 含 sciencedirect.com / sciencedirectassets.com，或无 url 且 DOI 为 `10.1016/` |
| **运行级拦截** | CDP 在请求发出前拦截 ScienceDirect 导航和 PDF 请求，包括重定向。需要手动下载的条目标为 `sd_manual` |
| **交付** | `<out>/sciencedirect_manual.tsv`（filename / manual_url / doi / title / journal / year / note）+ 终端逐条打印 |
| **手动下载方式** | 在已登录 WebVPN 的 Edge 里打开 `manual_url`，用出版商页面自带的 PDF 按钮下载 |

**Elsevier 旗下非 ScienceDirect 站点**（如 `cell.com`）：仍按普通出版社自动尝试，
但受「单篇最多 3 次访问」与「50 篇/小时」约束。

### RSC Publishing (pubs.rsc.org)

| 项目 | 说明 |
|------|------|
| **URL 模式** | `https://pubs.rsc.org/en/content/articlepdf/{year}/{journal}/{doi_code}` |
| **URL 修复** | TSV 中的 URL 缺少 year 和 journal 段：`/articlepdf/d4ee02970d` → `/articlepdf/2024/ee/d4ee02970d` |
| **Cloudflare** | WebVPN 下几乎不弹 |
| **下载方式** | **JS fetch** — PDF 内联显示 |
| **速度** | ~8秒/篇 |
| **可靠性** | ~90% |

**RSC DOI 解析规则**：
```
DOI: 10.1039/d4ee02970d
      └─ d4ee02970d
         d = 前缀
         4 = 年份 (2020 + 4 = 2024)
         ee = 期刊代码 (Energy & Environmental Science)
         02970d = 文章 ID
```

```python
code = doi.split('/')[1]  # d4ee02970d
year = 2020 + int(code[1])
journal = code[2:4]
correct_url = f"https://pubs.rsc.org/en/content/articlepdf/{year}/{journal}/{code}"
```

**易踩的坑**：
- ❌ 直接使用 TSV 中的 URL → 404
- ❌ 期刊代码长度固定为 2 字符（ta, ee, nj, gc, sc 等）
- ❌ 年份是 `2020 + digit`（不是 `2000 + digit`！坑过无数次）
- ✅ URL 加上 `/year/journal/` 段即可

### Science / AAAS (science.org)

| 项目 | 说明 |
|------|------|
| **URL 模式** | `https://www.science.org/doi/pdf/{DOI}` |
| **URL 修复** | 无需修复 |
| **Cloudflare** | WebVPN 下不弹或秒过 |
| **下载方式** | **JS fetch** — PDF 内联显示 |
| **速度** | ~5秒/篇 |
| **可靠性** | ~100% |

---

## CDP 代理架构

### API 端点

| 端点 | 方法 | 参数 | 说明 |
|------|------|------|------|
| `/guarded/new?url=` | GET/PUT | url | 创建新标签页并安装请求拦截 |
| `/guarded/navigate?target=&url=` | GET | target, url | 安装拦截后导航 |
| `/eval?target=&guard=request-stage` | POST | body=JS | 在带请求拦截的标签页执行 JavaScript |
| `/info?target=` | GET | target | 获取标签页信息 |
| `/close?target=` | GET | target | 关闭标签页 |
| `/targets` | GET | — | 列出所有标签页 |
| `/health` | GET | — | 健康检查 + 连接池大小 |

### 连接池设计

每个标签页的导航、执行脚本和网络拦截共用同一条 WebSocket 连接。自动化标签页保持请求拦截直到关闭。用于读取已有标签页的连接会在空闲两分钟后回收。代理仅监听本机回环地址。

### WebSocket 消息格式

CDP 协议要求 `id` 必须是**整数**（不能是字符串），否则返回 `"Message must have integer 'id' property"`。

---

## 下载方式对比

> **v2 起统一为「页面内 JS fetch」**，文件监控路径已废弃（并发竞态，见坑 5）。

| 方式 | 适用出版社 | 原理 | 优点 | 缺点 |
|------|-----------|------|------|------|
| **页面内 JS fetch**（现行） | ACS, Wiley, RSC, Science | 落地页找 PDF 链接 → 页面内 `fetch()` → `arrayBuffer()` → base64 分块传回 | 无并发竞态、不依赖文件系统、可校验 | 需 CDP 传 base64，大文件分块多 |
| **智能网关** | 需要网关机构认证的出版社 | 通过已登录的网关进入文章或 PDF 页面 | 复用机构授权 | 网关访问串行执行 |
| ~~文件监控~~（已废弃） | ~~ACS~~ | Edge 自动下载到 `~/Downloads`，脚本监听移动 | 极快 | **多线程互相抢文件**，已弃用 |

### 页面内 fetch 的实现细节

```javascript
// Step 1: 在页面内找候选 PDF 链接并 fetch
const hrefs = [...new Set(
    [...document.querySelectorAll('a[href]')]
        .map(a => a.getAttribute('href'))
        .filter(h => h && /\.pdf|article-pdf|pdfdirect|articlepdf/i.test(h))
        .map(h => new URL(h, location.href).href)
)];
const cands = [...hrefs];
if (location.href.match(/\.pdf|article-pdf|pdfdirect|articlepdf/i)) cands.unshift(location.href);

for (const u of cands) {
    const r = await fetch(u, { credentials: 'include' });
    if (!r.ok) continue;
    const ab = await r.arrayBuffer();
    const head = String.fromCharCode(...new Uint8Array(ab.slice(0, 5)));
    if (head !== '%PDF-') continue;      // ← 关键：魔数校验，别把 HTML 当 PDF
    window.__xmuPDFBytes = new Uint8Array(ab);
    return JSON.stringify({ ok: true, size: ab.byteLength, url: u });
}

// Step 2: 分块 base64 传输（每块 512KB）
const bytes = window.__xmuPDFBytes.slice(start, end);
let bin = '';
for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
return btoa(bin);
```

**坑**：`String.fromCharCode.apply(null, arr)` 有栈溢出风险 — 需要按 0x8000 (32KB) 分块处理。

**坑**：各出版社的 PDF 链接位置不一致（RSC 用 `/en/content/articlepdf/{year}/{journal}/{code}`，
Wiley 用 `/doi/pdfdirect/`，ACS 用 `/doi/pdf/`），**不要**试图用一条统一 URL 规则覆盖所有出版社 — 实测 RSC 统一 fetch 路径失败。
每家保留各自已验证的 URL 模式，靠 `resolve_publisher_url()` 分派。

---

## 批量下载脚本

### 使用方法

```bash
SKILL=~/.claude/skills/xmu-literature-downloader

# 0. 【必须，最先做】向用户说明 ScienceDirect 风险，并拆分清单
#    属于 ScienceDirect 的条目不会自动下载，会写进 <out>/sciencedirect_manual.tsv
#    交给用户手动下载（脚本启动时也会自动做一次分流并打印清单）

# 1. 启动 Edge + CDP 代理（后台任务方式，别用 & ）
bash $SKILL/scripts/start_cdp.sh

# 2. 【必须】提醒用户在 Edge 中登录 https://webvpn.xmu.edu.cn/
#    登录成功标志：页面出现「XXX 欢迎您」

# 3. 【必须】跑前置自检，不通过就别下载
python3 $SKILL/scripts/preflight.py --probe

# 4. 下载（默认已限速 50 篇/小时，单篇撞验证页后最多访问 3 次）
python3 $SKILL/batch_download.py --limit 0 --workers 3
```

### CLI 参数

```
batch_download.py
  --tsv PATH           清单 TSV（默认 skill 目录下的 manual_download.tsv）
  --out DIR            PDF 输出目录（默认 skill 目录下的 pdfs/）
  --limit N            最多下载 N 篇（0 = 全部）
  --workers N          并发线程数（默认 3）
  --retries N          单篇重试次数（默认 2，仅用于网络/校验等普通错误；撞过验证页不再重试）
  --no-skip            即使已存在也强制重新下载
  --rate-per-hour N    1–50。每滚动小时的启动篇数上限。默认 50，篇间隔为 3600/N 秒
  --max-nav N          1–3。从首次遇到验证页起的单篇导航上限，默认 3
  --retry-manual       重新尝试上次「验证未通过」的条目（默认跳过）
```

**环境变量**：`XMU_MANUAL_VERIFY_TIMEOUT`（首次等人工验证，默认 180s）、
`XMU_MANUAL_VERIFY_RETRY_TIMEOUT`（后续几次，默认 60s）、
`XMU_MAX_NAV_PER_ITEM`（默认 3）、`XMU_RATE_PER_HOUR`（默认 50）。

**退出码**：`0` = 全部成功；`1` = 环境问题（代理没起等）；`2` = 有下载失败；
**`4` = 有条目待人工处理（验证未通过 / 被 pending 跳过），其余条目已正常处理**。
（旧版的 `3 = ScienceDirect 熔断` 已随「SD 转手动下载」移除。）

**产物**：
- `<out>/sciencedirect_manual.tsv` —— 需用户手动下载的 ScienceDirect 清单
- `<out>/.xmu_manual_pending.json` —— 验证未通过的条目（重跑默认跳过）

### 脚本结构（v7）

```
batch_download.py
├── is_science_direct_row() / is_sd_url()   # ★ ScienceDirect 判定（清单级 + 运行级）
├── split_science_direct() / write_sd_manifest()   # ★ 分流 + 写手动清单
├── NavBudget                   # ★ 单篇加载/导航预算（撞验证页后 ≤3 次）
├── RateLimiter                 # ★ 匀速节流 + 滚动窗口硬上限（50 篇/小时）
├── load_pending() / save_pending()   # ★ 验证未通过条目的跨运行记忆
├── _session()                  # trust_env=False 的 requests session
├── resolve_publisher_url(row)  # 各出版社 URL 模式分派 + DOI 兜底
├── FETCH_JS / CHUNK_JS         # 页面内取字节 + 分块 base64
├── fetch_pdf_bytes(tid)        # 分块取回完整 PDF 字节
├── validate_pdf(data, row)     # ★ 魔数 + 尾标 + 页数 + 标题关键词 四重校验
├── download_one(row, ...)      # 单篇下载（限速取号 + 导航预算 + 多路线降级）
└── main()                      # SD 分流 → pending 过滤 → 线程池调度 → 汇总
```

### download_one 执行流程（v7）

```
已有文件？→ validate_pdf → 通过则 skip（不占限速额度）；不通过则重下
  │
├─ is_science_direct_row() → 命中则返回 sd_manual（不发任何请求）
│
├─ RateLimiter.acquire()    ★ 匀速节流 + 滚动窗口硬上限
│
├─ 组装候选路线（SD 路线一律剔除，落地页解析到 SD 直接返回 sd_manual）
│   ├─ 落地页          = doi_landing_via_browser(doi)  ★ 通用化的关键
│   ├─ 落地页(libproxy)
│   ├─ PDF直链         = build_pdf_url(doi)（按 DOI 前缀硬编码，兜底用）
│   ├─ PDF直链(libproxy)
│   └─ [IEEE 专用] IEEE-stampPDF（arnumber 从落地页 URL 提取）
│
└─ for attempt in 1..retries:
    for (label, url) in 路线:
        ├─ NavBudget.take() —— 撞过验证页后累计超过 3 次 → 立即停止本篇
        ├─ libproxy 路线加全局锁串行（会话是浏览器级共享状态）
        ├─ 导航 → _wait_ready()（等 SPA 渲染）
        ├─ _verification_message() 机器人验证页：
        │   ├─ NavBudget.note_verify()（开始计数）
        │   ├─ proxy_front() 切前台 + 等用户点击（首次 180s / 之后 60s）
        │   ├─ 通过 → 继续取 PDF
        │   └─ 没点 → 换下一条路线（预算内），预算耗尽则停止本篇
        ├─ _is_rate_limit() 硬限流 → 该篇立即停止（manual）
        ├─ 候选链接落在 ScienceDirect → sd_manual
        ├─ _is_publisher_error() → 换下一条路线（订阅/认证类，普通失败）
        ├─ _pull_bytes() 三层降级：
        │   ├─ ① contentType 是 application/pdf？→ 同源 fetch(location.href) ★
        │   ├─ ② 落地页找 PDF 链接（4 类来源：a[href]/meta/iframe/data-*）→ fetch
        │   └─ ③ 导航到候选链接 → 同源 fetch（OUP/IEEE 属这类）
        └─ validate_pdf → 通过则落盘 ✓
    └─ 撞过验证页 → 本篇不再进入下一轮重试
```

★ 同源 fetch 是关键：CF 按 Sec-Fetch-Dest 区分导航与 XHR。
  导航打开的 PDF（location.href 已在 PDF 域内）用 fetch(location.href) 才不会被拦。

### v4 实测数据（2026-10-21 晚，13 篇样本）

当时用仅含 DOI 的清单进行 4 线程测试，13 篇均下载成功，用时 123 秒。从 v7 起，ScienceDirect 样本改为手动下载。

| 出版社 | 走的路线 | 页数 | 大小 |
|--------|---------|------|------|
| Science (AAAS) | 落地页 | 2 | 0.84 MB |
| Sci Reports | 落地页 | 15 | 4.86 MB |
| Springer Link | 落地页 | 22 | 1.77 MB |
| MDPI | 落地页 | 15 | 14.0 MB |
| Frontiers | 落地页 | 11 | 6.91 MB |
| Taylor & Francis | 落地页 | 4 | 0.40 MB |
| Springer Link（The European Physical Journal C） | 落地页 | 17 | 0.99 MB |
| OUP | 落地页 | 2 | 1.29 MB |
| ACS | 落地页 / PDF直链 | 12 | 9.18 MB |
| Wiley | 落地页 / PDF直链 | 11 | 5.77 MB |
| RSC | 落地页 | 12 | 5.79 MB |
| Elsevier | 落地页(libproxy) | 12 | 8.15 MB |
| IEEE | IEEE-stampPDF | 8 | 5.90 MB |

回归测试：原有 7 篇 Ru/Co₃O₄ 文献 **7/7 零失败，70 s**。
独立校验（PyMuPDF 复核，不信脚本自报）：13/13 全部 PASS，标题与目标文献逐一对应。

### TSV 格式

制表符分隔，**必须**包含 `filename` 与 `doi` 或 `url`：

```
filename	url	doi	title	journal	year
2023_JACS_Zhu_Ru_Co3O4.pdf	https://pubs.acs.org/doi/pdf/10.1021/jacs.3c05556	10.1021/jacs.3c05556	Selective Ru Incorporation...	JACS	2023
```

`title` 字段会被用于下载后的**标题关键词校验**（防下错文章），建议填英文原标题。
`url` 可以留空（只给 DOI 也能跑）。
**注意**：`url` 为空且 DOI 为 `10.1016/` 时会被判为 ScienceDirect，直接转入手动清单。
**列名大小写不敏感，且兼容 UTF-8 BOM**（Excel/WPS 导出的 TSV 天然带 BOM）。

---

## 常见故障排查

### 第一步永远是 preflight

```bash
python3 ~/.claude/skills/xmu-literature-downloader/scripts/preflight.py --probe
```

它会逐项告诉你是哪一环没通，比盲目重试快得多。

### Edge 远程调试无法连接

```bash
# ★ 必须带 --noproxy '*'，否则会被宿主的 http_proxy 劫持
curl -s --noproxy '*' http://127.0.0.1:9223/json/version

# 如果没有响应，重启 Edge
kill $(lsof -ti :9223)
"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
  --remote-debugging-port=9223 \
  --user-data-dir="$HOME/.xmu-literature-edge-profile" &
```

**注意**：端口在监听 ≠ 端口可用。9222 常常被别的进程占着并返回 404。
`cdp_proxy.mjs` 会自动探测，但手工排查时务必看 `/json/version` 的 JSON 体。

### CDP 代理报 timeout / 连不上

```bash
curl -s --noproxy '*' http://127.0.0.1:3456/health

# 如果 conns 很多（>20），重启代理：
kill $(lsof -ti :3456)
cd ~/.claude/skills/xmu-literature-downloader && node scripts/cdp_proxy.mjs
```

启动日志应打印 `[cdp-proxy] 浏览器 CDP 端口自动探测命中: 9223`。

### 标签页堆积

Edge 不会主动关闭旧的 about:blank 标签页。如果积累太多：
```python
import requests
s = requests.Session(); s.trust_env = False
targets = s.get("http://127.0.0.1:3456/targets").json()
for t in targets:
    if t["type"] == "page":
        s.get(f"http://127.0.0.1:3456/close", params={"target": t["id"]})
```

### 下载的 PDF 是 HTML 页面

v2 起 `validate_pdf()` 会自动拦截这类文件并重试，理论上不会落盘。
若仍遇到，手工检查：

```bash
head -c 8 paper.pdf   # 正常：%PDF-1.4   异常：<!DOCTYP
```

原因通常是：Cookie 过期 / WebVPN 未登录 / URL 模式错误。

### Cloudflare "请稍候…" 卡住不消失

- ACS/Science/RSC/Wiley：WebVPN 下 CF 应 5-10 秒自解。如果超过 60 秒，检查 WebVPN 是否登录。
- **v7 行为**：非 ScienceDirect 出版社遇到验证页 → 把标签页切到前台并等你手动点击
  （首次 `XMU_MANUAL_VERIFY_TIMEOUT=180s`，后续 `XMU_MANUAL_VERIFY_RETRY_TIMEOUT=60s`）。
  - 点过 → 自动继续取 PDF。
  - **没点 → 换下一条路线再试，但该篇累计不超过 3 次加载/导航**（`--max-nav`），
    到顶立即停止，状态记为 `manual` 并写入 `<out>/.xmu_manual_pending.json`；
    **下次重跑默认跳过**，确认可以再试时加 `--retry-manual`。
- **ScienceDirect 不会走到这里** —— v7 起它根本不自动下载（拆进手动清单）。
- 如果所有出版社都卡 CF：WebVPN session 可能过期，重新登录。

### ScienceDirect 相关（v7：手动下载）

ScienceDirect 会监测自动化下载程序并可能向机构发出警告，因此：

- 脚本**不会**请求 `sciencedirect.com` / `sciencedirectassets.com`；
- 清单里属于 SD 的条目会写进 `<out>/sciencedirect_manual.tsv` 并逐条打印，请手动下载；
- 若 DOI 或 PDF 链接重定向到 ScienceDirect，CDP 在请求发出前拦截，再将条目转入手动清单。
- `preflight.py` 也不再探测 SD（`--check-libproxy` 只看网关登录态）。

非限流类的整条降级链失败（直连落地页 → libproxy 落地页 → PDF 直链 → libproxy 直链）仍归为普通失败，
典型原因是：厦大统一身份认证未登录（`libproxy.xmu.edu.cn` 首页有「登录」入口）、
或该文章不在机构订阅范围内。

### 限速相关

- 默认 ≤50 篇/小时：篇间隔 ≥72 s + 滚动 1 小时窗口硬上限，到上限会打印
  `⏳ 限速等待 Ns（滚动 1 小时内已发起 x/50 篇）` 并原地等待。
- 已有且校验通过的文献、清单阶段分流的 ScienceDirect 条目以及默认跳过的待人工条目不占额度。运行中才发现的 ScienceDirect 条目计入已启动篇数。
- `--rate-per-hour` 和 `XMU_RATE_PER_HOUR` 只接受 1–50。

### Python 类型注解兼容性

`batch_download.py` 可能被 `/usr/bin/python3`（3.9）或 Homebrew `python3`（3.14+）调用，所以类型注解统一用 `Optional[X]` 以兼容两者：
```python
from typing import Optional
def foo() -> Optional[str]:  # ✅
def foo() -> str | None:      # ❌ 3.9 报错，3.10+ 才行
```

### 并发下载的竞态条件

v2 已通过「统一页面内 fetch + 每线程独立 Session + 每线程独立标签页 + `safe_print` 锁」消除竞态。
`~/Downloads` 文件监控路径已废弃（见坑 5）。

---

## 已验证信息

### 已确认可用的 URL 模式

```
ACS:       https://pubs.acs.org/doi/pdf/{DOI}
Wiley:     https://onlinelibrary.wiley.com/doi/pdfdirect/{DOI}
RSC:       https://pubs.rsc.org/en/content/articlepdf/{YEAR}/{JOURNAL}/{CODE}
Science:   https://www.science.org/doi/pdf/{DOI}
SD:        ⛔ v7 起不自动下载 → 写入 <out>/sciencedirect_manual.tsv 交用户手动处理
```

### 2026-10-21 实测验证（5 篇 Ru/Co₃O₄ 核心文献）

**v1（旧版，文件监控 + JS fetch 混合）**：5/5 成功，总耗时 **84 s**。

**v2（改进版，统一页面内 fetch + 四重校验）**：5/5 成功，总耗时 **23 s**，3 线程并发：

| # | 文献 | 出版社 | 页数 | 大小 | 结果 |
|---|------|--------|------|------|------|
| 1 | Zhu 2023 JACS `10.1021/jacs.3c05556` | ACS | 12 | 9.63 MB | ✓ |
| 2 | Huo 2025 JACS `10.1021/jacs.5c00665` | ACS | 12 | 10.07 MB | ✓ |
| 3 | Jiang 2025 AFM `10.1002/adfm.202509656` | Wiley | 11 | 6.05 MB | ✓ |
| 4 | Hao 2024 EES `10.1039/D3EE04338J` | RSC | 12 | 6.08 MB | ✓ |
| 5 | Zhu 2025 JACS `10.1021/jacs.5c12381` | ACS | 11 | 7.21 MB | ✓ |

**加速 3.6 倍的原因**：废弃了 `~/Downloads` 文件监控（省掉轮询等待），
页面内一次 fetch 直接拿全量字节，省掉浏览器的下载落盘环节。

**校验结论**（独立于脚本自检，用 PyMuPDF 复核）：
5 篇全部 `%PDF-` 魔数 + `%%EOF` 尾标 + 文字层可解析 + 首页标题与目标文献逐一对应。
与 v1 下载的副本逐字比对，**正文文本哈希完全一致**（md5 差异仅来自出版商内嵌文档 ID / 时间戳元数据）。

**幂等性**：重跑 → 5 篇全部 `⏭ 已存在且有效`（0 s）。
**容错性**：故意把某篇替换成 54 字节的 HTML 错误页 → 自动识别「存在但无效」并重新下载成功。

### v3 实测验证（Elsevier 支持 + BOM 修复）

**v3 引入**：Elsevier/ScienceDirect 支持（libproxy 智能网关路径）、TSV 的 UTF-8 BOM 兼容。

**测试 1：2 篇 Elsevier + 2 篇对照（4 篇混跑）** —— 4/4 成功，**9 秒**：

| # | 文献 | 出版社 | 页数 | 大小 | 结果 |
|---|------|--------|------|------|------|
| 1 | Zhang 2025 Appl. Catal. B `10.1016/j.apcatb.2024.124845` | Elsevier | 12 | 8.34 MB | ✓ 经 libproxy |
| 2 | Wang 2026 Appl. Catal. B `10.1016/j.apcatb.2025.126341` | Elsevier | 11 | 9.61 MB | ✓ 经 libproxy |
| 3 | Hao 2024 EES `10.1039/D3EE04338J` | RSC | 12 | 5.94 MB | ✓ 直连 |
| 4 | Jiang 2025 AFM `10.1002/adfm.202509656` | Wiley | 11 | 5.91 MB | ✓ 直连 |

**测试 2：仅给 DOI、不给 url** —— 2/2 成功，13 秒，PII 自动解析
（`PII 解析成功: S0926337324011597` / `S0926337325013244`）。

**测试 3：回归** —— 原 5 篇（ACS×3 + Wiley + RSC）5/5 成功，21 秒，v3 改动未破坏既有路径。

**独立校验**：4/4 全部 `%PDF-` + `%%EOF` + 文字层可解析 + 首页标题与目标文献逐一对应。

**同批发现的 BOM 缺陷**：Excel/WPS 导出的 TSV 默认带 UTF-8 BOM，首列列名变成 `﻿url`，
`row.get("url")` 永远为 None。已修：用 `utf-8-sig` 打开 + 清洗列名（`read_rows()`）。

### 更早的测试用例

| DOI | 出版社 | 文件大小 |
|-----|--------|---------|
| 10.1021/acscatal.3c01914 | ACS Catalysis | 4.4 MB |
| 10.1002/aenm.202301948 | Adv. Energy Mater. (Wiley) | 4.8 MB |
| 10.1016/j.apcatb.2024.123744 | Appl. Catal. B (Elsevier) | 3.4 MB |
| 10.1039/d4ee02970d | Energy Environ. Sci. (RSC) | 3.3 MB |
| 10.1126/science.aec5465 | Science | 1.0 MB |

---

## 项目文件结构

```
xmu-literature-downloader/
├── SKILL.md                         ← 本文件
├── README.md                        ← 快速使用教程
├── INSTALL.md                       ← 安装与升级
├── requirements.txt                 ← Python 依赖
├── manual_download.tsv              ← 默认清单（filename/url/doi/title/journal/year）
├── scripts/
│   ├── preflight.py                 ← ★ 前置自检（代理/端口/登录/授权 四项）
│   ├── cdp_proxy.mjs                ← CDP 代理（请求拦截 + 连接池）
│   ├── cdp_open_url.mjs             ← 辅助：打开 URL
│   ├── browser_pdf_downloader.mjs   ← 辅助：下载已知链接的 PDF
│   ├── extract_pdf_text.py          ← 辅助：提取 PDF 文本验证
│   └── start_cdp.sh                 ← 一键启动 Edge + 代理（自动探测 + 复用已有代理）
├── batch_download.py                ← ★ 核心：批量下载脚本（v7：SD 分流 + 3 次访问上限 + 限速）
├── preprocess_elsevier.py           ← 从现有文章链接离线提取 PII
├── package.json                     ← Node 依赖（仅 ws 一个）
├── examples/
│   ├── manifest-template.tsv
│   ├── cas-retry-template.tsv
│   ├── publisher-verification-template.tsv
│   └── multipublisher_benchmark.tsv  ← v4 的 13 篇历史测试样本
└── agents/openai.yaml
```

> 安装后需先 `npm install`（拉取 `ws`）与 `pip install -r requirements.txt`；
> `node_modules/` 被仓库 `.gitignore` 忽略，不随仓库分发。

---

## 在其他项目中使用

1. 复制 `scripts/cdp_proxy.mjs`、`scripts/preflight.py`、`batch_download.py` 到新项目
2. 准备一个 TSV 文件，包含 `filename` 和 `doi`/`url` 列（建议也带 `title` 用于校验）
3. 启动 Edge（带 `--remote-debugging-port=9223`）+ 代理
4. **提醒用户手动登录 WebVPN** —— 这一步无法自动化
5. 跑 `preflight.py --probe` 确认就绪
6. **先向用户说明 ScienceDirect 风险并拆分清单**（脚本会自动分流并写 `sciencedirect_manual.tsv`，
   但必须由 agent 把清单转达给用户）
7. 运行 `batch_download.py --tsv your.tsv --out ./pdfs`（默认已限速 50 篇/小时）

如果出版社不在支持列表中，遵循以下调试流程：
1. 在浏览器中手动打开 PDF URL，观察行为（内联显示？跳转？直接下载？）
2. 按行为在 `resolve_publisher_url()` 里补该出版社的 URL 模式（**不要**试图统一所有出版社的 URL 规则）
3. 如果 403/CF，检查是否需要机构认证或修改 URL
4. 测试单个 URL 后再批量运行
5. 新增出版商后记得更新 `validate_pdf()` 的标题关键词校验与 SKILL.md 的「已确认可用的 URL 模式」表
