# F8c 隔离 Paseo 预检

在 Windows PowerShell 中进入插件根目录。准备 Paseo 0.17.4、Node 24.22.2（带 npm）、Git、tar、可读取的 npm 缓存、Playwright Core 1.64.0 和 Chromium Headless Shell。先确认这台机器没有另一趟 F8 运行。三趟命令串行执行，每次生成独立目录，使用同一个专用端口。

~~~powershell
$env:PATH='D:\CCSwitch\paseo-qq\work\reviews\sol-feishu-baseline\runtime\node-v24.22.2-win-x64;'+$env:PATH
$env:NODE_OPTIONS=''
$F8Cli='C:\Program Files\Paseo\resources\bin\paseo.cmd'
$F8Rev='491961c19c9d8d9e7588a305c866480ef40e78bb'
$F8NpmCache='C:\Program Files\nodejs\node_cache'
$F8Playwright='D:\CCSwitch\_iso\ui-probe\node_modules\playwright-core'
$F8Browser="$env:LOCALAPPDATA\ms-playwright\chromium_headless_shell-1237\chrome-headless-shell-win64\chrome-headless-shell.exe"

node tests/smoke/preflight.mjs --self-test
# 预期退出 0，F8c-01 至 F8c-06 和 F8c-R1-01 至 F8c-R1-05 共 11 项通过。

function Invoke-F8Preflight($Mode, [switch]$InjectFailure) {
    $F8Root='D:\CCSwitch\_iso\f8-'+[guid]::NewGuid().ToString('N').Substring(0,12)
    $F8Args=@(
        '--cli', $F8Cli, '--run-root', $F8Root, '--source', "$F8Root\src\feishu-bots",
        '--commit', $F8Rev, '--npm-cache', $F8NpmCache, '--playwright', $F8Playwright,
        '--browser', $F8Browser, '--port', '16891', '--mode', $Mode
    )
    if ($InjectFailure) { $F8Args+='--inject-failure' }
    node tests/smoke/preflight.mjs @F8Args
    Write-Host "F8 preflight exit=$LASTEXITCODE"
}

Invoke-F8Preflight production
Invoke-F8Preflight development
Invoke-F8Preflight development -InjectFailure
~~~

生产和开发模式各应退出 0。注入失败应退出 1，输出 F8c-17，并同时报告浏览器、认证 WebSocket、daemon、拒绝代理及 F8c-18 清理成功，以及现网快照一致。现网快照有差异时输出 `BLOCKED: production baseline changed` 并退出 1。缺少依赖路径时在启动前输出 `missing dependency path: …` 并退出 1。其他错误也退出 1，按最后一条场景标识以及错误消息排查。退出非零后应先检查清理结果，再生成新根重跑。出现归属错误时保留证据，由操作者核对进程和锁。

## 隔离与证据

- 驱动从指定提交生成 Git 归档。源目录参数必须是该次新根下的 src\feishu-bots。只按锁文件的 SHA-512 读取生产依赖缓存，为本次 npm 建独立缓存。npm 使用离线模式和禁用脚本。缓存缺失在启动前失败。
- 0.17.4 的安装包底层入口承担启动，直接传递 PASEO_NODE_ENV。安装、列出、停止都使用原 paseo.cmd。每个命令经同一个守卫检查唯一的绝对 --home。daemon 监听 127.0.0.1，关闭 relay 和 terminal agent hooks。端口 16868 保留给现网。
- 运行子进程使用新 profile 和拒绝代理 127.0.0.1:9。浏览器页面路由只允许本趟的 HTTP/WS。真机步骤仅访问隔离 daemon。合成代理探针使用保留域 f8-probe.invalid。同机取证依靠代理、目录和归属检查。代理覆盖遵守代理设置的请求。
- 每趟日志输出实际版本、源归档指纹、运行路径、监听与进程归属、以及现网 PID、监听和稳定文件 SHA-256 的前后快照。截图保存在本趟根的 unconfigured.png。WebUI 在独立浏览器 profile 中登记本趟回环主机。页面上的 1 条合成绑定来自本趟 state.json，用于验证插件读取的是隔离数据。凭据控件保持未配置。
- daemon 就绪期限 45 秒，停机期限 20 秒，CLI 子进程外层期限 120 秒。浏览器操作期限 20 秒，client 连接期限 8 秒。清理后保留本趟归档、配置、截图和日志。证据 JSON 不输出本地认证凭据。

## F8a / F8b 合入后的接入点

后续驱动可在 harness.mjs 的拒绝代理就绪后、daemon 启动前接入 startFakeLark()，将经过严格校验的 origin 仅传给隔离 daemon 子进程。使用当前取得的认证 client 和 WebUI 页面完成两个 mock agent 的创建、设置页凭据保存、WS 就绪、回合与审批观察。按页面及 client、daemon、假服务的顺序独立关闭，假服务保持到插件 WS 退出。源提交参数应更新为包含试验接线的可信提交。
