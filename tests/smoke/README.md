# F8c 隔离 Paseo 预检

在 Windows PowerShell 中进入插件根目录。准备 Paseo 0.17.4、Node 24.22.2（带 npm）、Git、tar、可读取的 npm 缓存、Playwright Core 1.64.0、Chromium Headless Shell 和本工作区的 npm 依赖。先确认这台机器没有另一趟 F8 运行。复验命令串行执行，每次生成独立目录。

~~~powershell
$env:PATH='D:\CCSwitch\paseo-qq\work\reviews\sol-feishu-baseline\runtime\node-v24.22.2-win-x64;'+$env:PATH
$env:NODE_OPTIONS=''
$F8Cli='C:\Program Files\Paseo\resources\bin\paseo.cmd'
$F8Rev='bc46a41a691e43e96ba7e2108124bf4a4b2f64cf'
$F8NpmCache='C:\Program Files\nodejs\node_cache'
$F8Playwright='D:\CCSwitch\_iso\ui-probe\node_modules\playwright-core'
$F8Browser="$env:LOCALAPPDATA\ms-playwright\chromium_headless_shell-1237\chrome-headless-shell-win64\chrome-headless-shell.exe"

node tests/smoke/preflight.mjs --self-test
# 预期退出 0，共 14 项通过。

function Invoke-F8Preflight($Scenario, $Mode='development', [switch]$InjectFailure) {
    $F8Root='D:\CCSwitch\_iso\f8-'+[guid]::NewGuid().ToString('N').Substring(0,12)
    $F8Args=@(
        '--cli', $F8Cli, '--run-root', $F8Root, '--source', "$F8Root\src\feishu-bots",
        '--commit', $F8Rev, '--npm-cache', $F8NpmCache, '--playwright', $F8Playwright,
        '--browser', $F8Browser, '--port', '16891', '--mode', $Mode, '--scenario', $Scenario
    )
    if ($Scenario -in @('lark','full')) { $F8Args+=@('--lark-port', '16892') }
    if ($InjectFailure) { $F8Args+='--inject-failure' }
    node tests/smoke/preflight.mjs @F8Args 2>&1 | Tee-Object -Variable F8Output
    $F8Exit=$LASTEXITCODE
    Write-Host "F8 preflight exit=$F8Exit"
    $F8Lines=@($F8Output | ForEach-Object { "$_" })
    if ($F8Lines -cnotcontains '{"step":"production comparison","result":"pass"}') {
        throw 'Missing evidence that the production comparison ran and passed'
    }
    if ($F8Lines -cnotcontains '{"step":"F8c-18 isolated cleanup verified","result":"pass"}') {
        throw 'Missing evidence that isolated cleanup passed'
    }
    if ($InjectFailure) {
        if ($F8Exit -ne 1 -or @($F8Lines -match '^F8c-17 injected failure').Count -ne 1) {
            throw 'Expected injected failure after the selected checks'
        }
    } elseif ($F8Exit -ne 0) {
        throw "Unexpected preflight exit $F8Exit"
    }
}

Invoke-F8Preflight lark       # 判据 4 后半，检查 F8c-25
Invoke-F8Preflight mock       # 判据 5，检查 F8c-22、F8c-23、F8c-24
Invoke-F8Preflight full       # 同一隔离实例验证两条判据
Invoke-F8Preflight full -InjectFailure
~~~

正常预检应退出 0。注入失败在所选判据已通过后抛出，预期退出 1 并输出 F8c-17。两种退出都要检查 F8c-18 和 JSON `{"step":"production comparison","result":"pass"}`。对照记录由比对成功后的返回值生成，前后快照各自的日志不足以证明执行了比对。现网快照有差异时输出 `BLOCKED: production baseline changed` 并退出 1。缺少依赖路径时在启动前输出 `missing dependency path: …` 并退出 1。出现归属错误时保留证据，由操作者核对进程和锁。

只运行原第一轮的预检可用 `Invoke-F8Preflight base -Mode production` 或 `Invoke-F8Preflight base`。命令行省略 `--scenario` 时默认为 `base`。

## 隔离与证据

- 驱动从指定提交生成 Git 归档。源目录参数必须是该次新根下的 src\feishu-bots。只按锁文件的 SHA-512 读取生产依赖缓存，为本次 npm 建独立缓存。npm 使用离线模式和禁用脚本。缓存缺失在启动前失败。
- 0.17.4 的安装包底层入口承担启动，直接传递 PASEO_NODE_ENV。安装、列出、停止都使用原 paseo.cmd。每个命令经同一个守卫检查唯一的绝对 --home。daemon 监听 127.0.0.1，关闭 relay 和 terminal agent hooks。端口 16868 保留给现网。
- 运行子进程使用新 profile 和拒绝代理 127.0.0.1:9。浏览器页面路由只允许本趟的 HTTP/WS。真机步骤仅访问隔离 daemon。合成代理探针使用保留域 f8-probe.invalid。同机取证依靠代理、目录和归属检查。代理覆盖遵守代理设置的请求。
- 每趟日志输出实际版本、源归档指纹、运行路径、监听与进程归属、以及现网 PID、监听和稳定文件 SHA-256 的前后快照。截图保存在本趟根的 unconfigured.png。WebUI 在独立浏览器 profile 中登记本趟回环主机。页面上的 1 条合成绑定来自本趟 state.json，用于验证插件读取的是隔离数据。凭据控件保持未配置。
- daemon 就绪期限 45 秒，停机期限 20 秒，CLI 子进程外层期限 120 秒。浏览器操作期限 20 秒，client 连接期限 8 秒。清理后保留本趟归档、配置、截图和日志。证据 JSON 不输出本地认证凭据。

## 假飞书与 mock agent

- `lark` 和 `full` 要求包含 F8b 接线的归档提交。假服务绑定 `127.0.0.1:16892`，守卫要求其端口与 daemon 不同。`FEISHU_BOTS_F8_ORIGIN` 只传给隔离 daemon 启动进程及其后代。
- 驱动每次生成符合 F8 格式的合成凭据，等真实设置页显示「未配置」，再填入并点击「保存并连接」。F8c-25 记录假服务成功处理的 token、Bot 信息和 WS 发现请求序号，以及 WS 升级、SDK ping 和 WebUI「运行中」。失败诊断隐藏合成 Secret。
- `mock` 和 `full` 要求 `PASEO_NODE_ENV=development`。F8c-22 记录两个由真实 daemon 创建并读回的 `mock` agent。F8c-23 记录 `ten-second-stream` 的实时文本增量和完成事件。F8c-24 记录待审批、API 响应及审批清空。
- 先关闭浏览器与认证 client，再停止 daemon。假服务在 daemon 停机前保持在线，以独立记录 SDK WebSocket 关闭。随后关闭假服务并核对其 TCP、WS 和等待器归零。隔离凭据文件在清理确认后移除。

## F8d 端到端冒烟

在 Windows PowerShell 中进入插件根目录，复用上述环境准备与端口约定（daemon `127.0.0.1:16891`、假飞书 `127.0.0.1:16892`），从新隔离 home 依次验证设置页测试保存、F1 配对进群、文本收发与重投幂等、CardKit 流式状态卡、审批卡按钮回调、F6 自动建群及退群解绑。

~~~powershell
$env:PATH='D:\CCSwitch\paseo-qq\work\reviews\sol-feishu-baseline\runtime\node-v24.22.2-win-x64;'+$env:PATH
$env:NODE_OPTIONS=''
$F8Cli='C:\Program Files\Paseo\resources\bin\paseo.cmd'
$F8Rev=(git rev-parse HEAD)
$F8NpmCache='C:\Program Files\nodejs\node_cache'
$F8Playwright='D:\CCSwitch\_iso\ui-probe\node_modules\playwright-core'
$F8Browser="$env:LOCALAPPDATA\ms-playwright\chromium_headless_shell-1237\chrome-headless-shell-win64\chrome-headless-shell.exe"

node tests/smoke/run.mjs --self-test
# 预期退出 0，共 12 项离线契约自测通过。

function Invoke-F8Smoke($Model='ten-second-stream', [switch]$InjectFailure) {
    $F8Root='D:\CCSwitch\_iso\f8-d-'+[guid]::NewGuid().ToString('N').Substring(0,10)
    $F8Args=@(
        '--cli', $F8Cli, '--run-root', $F8Root, '--source', "$F8Root\src\feishu-bots",
        '--commit', $F8Rev, '--npm-cache', $F8NpmCache, '--playwright', $F8Playwright,
        '--browser', $F8Browser, '--port', '16891', '--lark-port', '16892',
        '--model', $Model
    )
    if ($InjectFailure) { $F8Args+='--inject-failure' }
    node tests/smoke/run.mjs @F8Args 2>&1 | Tee-Object -Variable F8Output
    $F8Exit=$LASTEXITCODE
    Write-Host "F8d smoke exit=$F8Exit"
    $F8Lines=@($F8Output | ForEach-Object { "$_" })
    if ($F8Lines -cnotcontains '{"step":"production comparison","result":"pass"}') {
        throw 'Missing evidence that the production comparison ran and passed'
    }
    if ($F8Lines -cnotcontains '{"step":"F8c-18 isolated cleanup verified","result":"pass"}') {
        throw 'Missing evidence that isolated cleanup passed'
    }
    $SummaryLine = $F8Lines | Where-Object { $_ -match '"step":"F8d-07 summary"' } | Select-Object -Last 1
    if (-not $SummaryLine) { throw 'Missing F8d-07 summary record' }
    if ($InjectFailure) {
        if ($F8Exit -ne 1 -or @($F8Lines -match 'F8d-07 injected failure').Count -lt 1) {
            throw 'Expected injected failure exit 1 after cleanup'
        }
    } elseif ($F8Exit -ne 0) {
        throw "Unexpected smoke exit $F8Exit"
    }
}

Invoke-F8Smoke
Invoke-F8Smoke
Invoke-F8Smoke -InjectFailure
~~~

- 若快回合未能产生 CardKit 预览更新，判据 4（`F8d-04`）会显式失败；可通过 `--model one-minute-stream` 调长合成流式窗口后复跑。
- 每趟保留脱敏后的 `<run-root>/evidence/summary.json` 及截图（`01-unconfigured.png` 至 `05-unbound.png`）；日志与摘要均不包含合成 App Secret、配对码、本地认证凭据、tenant token 或 WS ticket 原文。

## M5d 原应用交接预演

使用任务目录 `impl/M5d-接线/evidence/live.mjs`，从任务目录执行，使用 Node 24。脚本沿用 B7 的隔离 daemon、配置 2 和脱敏录屏。先用 `tools/feishu-lock.mjs acquire M5d` 取得实测锁。关闭本趟浏览器、daemon 和测试 WS，再释放实测锁。

- T2 担任测试管家并保持同一条 WS。由已验身的主人先在 T2 私聊发消息，为现有身份记录补记 Union ID。凭据由脚本读取指定的测试密钥文件。
- T 全程使用原 App ID、原私聊和「多机器人测试群」。临时监听基于 M0b 的事件结构和真实 FeishuChannel 与协调器共用同一应用租约。先发送普通测试消息，另留一条真实事件作待对账样本。
- `coordinator.imports.createDraft` 保存停用草稿，`probeDraft` 仅用 HTTP。停止临时监听并确认关闭后调用 `beginHandoff`。在 T 私聊发送任意消息，核对应用作用域、Union ID 匹配、原事件未派发、欢迎回执及固定 agent。私聊和群 @ 各发一条，按消息 ID 和回复目的地核对。
- `rollback` 等插件 WS 和写链退出、保存待对账事件，再调用临时监听恢复。用私聊和群 @ 核对原会话；`withdraw` 删除本地目录项和凭据。晚发现的未确认事件通过 `recordUnconfirmed` 补记，无自动补发。
- 维护操作由宿主侧调用协调器，连接交接由 `importExternal` 提供退出证明、旧方事件快照及恢复方法。重启后要重新证明旧方退出。验身后的中断可调用 `resumeHandoff` 核对原事件。隔离验证脚本只操作 T、T2 和测试群。
