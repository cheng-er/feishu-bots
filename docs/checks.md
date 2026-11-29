# 插件检查手册

在插件根运行 `npm run check`，按双端类型检查 → Node 测试 → 独立规则检查执行，任何一步失败都会中止。单项复查：

```sh
node scripts/check.mjs --root . --rule IMPORT
```

不传 `--root` 时检查脚本所属的插件；不传 `--rule` 时执行所有规则。输出为逐行 JSON：违规含 `rule/file/line/reason`，路径相对插件根、分隔符为正斜杠、行号从 1 开始；汇总含 `rule/covered/violations`，覆盖数按不同文件计。最后一行是 `result`：`pass`（退出 0）、`fail`（退出 1）、`error`（退出 2）。缺入口或 tsconfig、源码语法错误、选中规则零覆盖、npm 或 git 工具出错不代表检查通过。JSON/包元数据的文件级诊断定位第 1 行。

## 规则

下表中的“登记”均指下一节的同一台账。检查器用 TypeScript AST 分析源文件，不会执行插件代码，也不以注释或字符串里的示例作为依赖。

| ID | 检查内容与原因 | 违规时怎么改 | 例外 |
| --- | --- | --- | --- |
| LAYOUT | 根代码仅两个入口，产品代码仅在 server、client、shared。tests、scripts、docs 不得从入口可达，以免开发代码进入宿主包。 | 将实现移到对应层，从入口移除开发依赖。 | 按违规文件登记 |
| HERMES | 从客户端入口沿本地依赖图检查，禁止 class 声明、class 表达式和正则字面量的 v 标志。 | 将仅服务端使用的类移到 server，或改用函数及 Hermes 支持的正则。 | 按违规文件登记 |
| IMPORT | 遍历两个入口的本地导入、再导出、字面量动态导入和 require；也检查尚未装配的产品源码。避免服务端依赖污染客户端或纯逻辑。 | client 仅用 client/shared、react、react-native、zod、SDK 根及 client、client/ui、client/react-native；shared 仅用 shared、zod、SDK 根；server/core 仅用 core、shared、zod；其他 server 不导入 client，SDK 仅限根、server、server/provider、server/usage、server/acp。仅 server/paseo/ 还可导入 @getpaseo/client 根入口和 /node。拆分公共契约或向 core 注入值。使用可解析的字面量模块路径。 | 按导入方登记 |
| SDK-PUBLIC | Paseo 导入必须命中显式插件允许清单（见 IMPORT），server/paseo/ 允许 @getpaseo/client 和 @getpaseo/client/node，内部子路径一律禁止；不自动信任 SDK 的 exports；client/host、internal、dist、daemon-client、DaemonClient 和 invokePluginRpc 不是插件公共接口。 | 使用公共 SDK 上下文、RPC 契约与公开子路径。 | 按调用方登记 |
| LARK-LOADER | SDK 值依赖会加载运行时代码；只有 server/channel/feishu/runtime-loader.ts 可在函数内装载它。类型依赖不触发装载，但仍须遵守 IMPORT。 | 在 loadLark() 中动态导入；类型只用声明级 import type / export type，不用行内 type；其他模块用 import type 或接收适配器。 | 按导入方登记 |
| NO-DIRNAME | 宿主 eval 缺少模块位置。检查产品代码中的 __dirname、__filename 标识符、同值字符串字面量和 import.meta。 | 由装配层传入宿主提供的位置。 | 按使用方登记。飞书加载器有一项 SDK 1.76.0 同步初始化占位例外。 |
| DIAG | console、标准输出/错误的诊断集中在 server/diag/ 以便脱敏；process.emitWarning 也只在诊断层使用；RPC 的 handle 属性 只在 server/rpc/ 注册以统一错误。 | 调用诊断接口或注册函数，而不是直接输出或注册。 | 按使用方登记 |
| FS-WRITE | 写文件、追加、重命名、建目录、删除、写模式 open 或创建写流，仅在 server/store/；复制、链接、截断、属性和时间修改、向量写等同步与 promises 形式同样受限，store 外不得导入或转导出写 API。避免绕过原子写。 | 委托 store；只读 open 明确使用只读标志，不能证明只读的标志按写处理。 | 按调用方登记 |
| I18N | 中日韩字符的字符串、模板、正则或 JSX 文本只许在 shared/i18n/zh-CN.ts、tests、docs、scripts/fixtures；避免默认界面混入硬编码译文。 | 在 en 和 zh-CN 建立同一键，从 UI 引用。产品目录的 JSON 键值也检查（i18n 目录除外）。 | 按使用方登记 |
| PERSONAL | 检查 Git 已跟踪及未被忽略的新文件路径和内容，防止本机路径、身份或凭据进入交付。无 Git 的独立 fixture 检查目录里的文件。 | 用中性示例、移除凭据并按需轮换；真实身份匹配模式只放本地；所有规则输出 file 和 reason 前均应用本地模式脱敏。 | 按命中文件登记，理由不要写原文 |
| PACKAGE | 检查清单、Paseo 版本范围、构建命令、公开文件白名单、锁文件 npmjs 来源与 integrity。运行时 dependencies 必须恰含 `@larksuiteoapi/node-sdk` 和 `@getpaseo/client`，两者均须为精确版本；运行 npm pack --dry-run --json --ignore-scripts，把真实清单与白名单、本地导入和素材交叉核对。上架 OVERVIEW 不写安装命令。 | 修正元数据、更新 shrinkwrap；补发依赖文件或删掉多发内容，把开发安装步骤移到 README。 | 按输出中的文件登记 |
| WINDOWS | scripts、tests 不从 new URL(...).pathname 取路径，包括先存入变量的 URL；避免盘符、空格与非 ASCII 路径出错。 | 用 fileURLToPath(url)，再调用 node:path。 | 按调用方登记 |
| CORE-PURE | server/core 只可引用下列白名单中的全局值，禁止动态 import()，以保持逻辑可重放。 | 按诊断中的标识符定位，改用参数传入时间、随机值或其他外部依赖。 | 按使用方登记 |
| ALLOW | 校验唯一例外台账；匹配已消失的登记输出 STALE_ALLOW 并算违规，避免永久放宽同一文件。 | 删除失效或重复登记，修正路径，补充具体理由。 | ALLOW 自身不能豁免 |

客户端可达文件不得使用 usePaseo 或 agent、workspace、project、terminal 的单数和复数状态 hook；设置页没有这些上下文，见 F2 裁定 2。请改用已注册的 RPC。

### CORE-PURE 的全局值白名单

这条规则检查自由标识符，不按名字误禁本文件的声明、导入或参数；类型位置、普通属性名不算全局值引用。例如，局部变量可以叫 `process`，但未绑定的 `performance`、`crypto`、`navigator` 或 `Buffer` 均不可用。允许的全局值仅有：

- `Math`、`JSON`、`Object`、`Array`、`String`、`Number`、`Boolean`、`BigInt`、`Symbol`、`Date`
- `Map`、`Set`、`WeakMap`、`WeakSet`、`Promise`、`RegExp`、`Error`、`TypeError`、`RangeError`、`SyntaxError`
- `Intl`、`TextEncoder`、`TextDecoder`、`Uint8Array`、`ArrayBuffer`、`DataView`
- `encodeURIComponent`、`decodeURIComponent`、`encodeURI`、`decodeURI`、`isFinite`、`isNaN`、`parseInt`、`parseFloat`、`structuredClone`、`undefined`、`NaN`、`Infinity`

不要从 `Math` 取 `random`（包括方括号、解构）；用静态可辨的成员名，例如 `Math.floor`。全局 `Date` 只允许带明确参数的 `new Date(x)`、`Date.parse` 和 `Date.UTC`，不允许取当前时间、解构或传递构造器。需要新全局时，加进白名单要在报告里说明理由。

## 登记和清除例外

唯一位置是 `scripts/check-allow.json`，初始为 `{"version":1,"items":[]}`。每项必须有 `rule`、`file`、`reason`，例如：

```json
{"rule":"DIAG","file":"server/legacy.ts","reason":"Temporary legacy logging pending adapter removal."}
```

以规则和文件精确配对，不使用目录或通配符；例外会消除该配对的所有违规，不是单行豁免。优先修复而不是登记。选查业务规则只对账该规则；单查 ALLOW 会执行台账引用的规则以核实登记是否仍然有效。工具错误不能豁免。

## 本地去个人化模式

`.local/personal-patterns.json` 不进 Git。格式：`{"version":1,"patterns":[{"name":"local-marker","regex":"synthetic-example-only"}]}`。name 用中性标识，regex 使用 JavaScript 正则语法。内置检查覆盖 Windows/macOS/Linux 用户目录、常见 API 密钥、Bearer、GitHub 令牌及 App Secret 赋值形态。没有本地文件时仍检查内置模式，并输出 `{"rule":"PERSONAL","notice":"NO_LOCAL_PATTERNS"}`；格式或正则错误则退出 2。命中原因只输出模式名称，不打印匹配文本。

## 测试与边界

`tests/checks/<ID>.test.mjs` 各自对 `scripts/fixtures/<ID>/{bad,good}` 运行真实 CLI。fixture 是规则的输入，不是检查器或插件运行代码；父插件的 PERSONAL 仍检查已跟踪的 fixture 内容。负例只用合成数据。开发树的节点、发布文件清单和 Git 跟踪集合用途不同；这些静态约束不是运行时沙箱。

产品代码不使用 process.getBuiltinModule、process.binding、module.require 或 createRequire；仅 server/channel/feishu/runtime-loader.ts 可用 createRequire。

客户端类型使用精确版本的 React Native 开发依赖；运行时组件由宿主提供，不打入插件。

## 受影响测试的必跑名单

按导入图挑受影响测试时，下面这些测试不靠导入发现改动，凡是改了 `server/`、`shared/` 或 `docs/范本.md`，一律加跑：

- `tests/docs/references.test.ts`：核对 `docs/范本.md` 引用的「文件:行号」仍指向原来的代码。行号漂了就按原行前后文改到新行号，不准删引用。

### 测试写法

等待循环（如 `until`、`untilSaved`、`advanceUntil`、`while` 轮询）里读 `state.json` 或其他插件数据文件时，一律使用 `tests/helpers/wait.ts` 导出的 `readJsonIfPresent`，拿到 `undefined` 视为尚未就绪继续等；不要直接 `readFile` + `JSON.parse` 或用裸 `catch {}` 吞掉所有异常。等待结束后做最终断言时可以继续使用严格读取。

