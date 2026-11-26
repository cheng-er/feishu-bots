# 通过真实 dispatcher 投递夹具

ID `TEST-01` · 类别 测试 · 场景 为卡片回调增加字段或修改 SDK 事件归一化 · 难度 中

## 什么时候用

当你要验证 SDK 事件名注册、嵌套 context 解包或按钮回执能否穿过 dispatcher 返回时用。不适用于只验证纯审批规则；媒体端口的仿真边界见下。

## 地道写法

两个上游测试分别覆盖真实分发与网络边界。插件的 FakeLark 保留 SDK dispatcher，只替换网络和客户端。用嵌套 context 的 wire envelope 从注册入口触发，既断言传给 runtime 的身份，也断言平台拿到的回执。

```ts
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { FakeLark, wireCardAction } from "./tests/fakes/fake-lark.ts";
import { FeishuChannel } from "./server/channel/feishu/feishu-channel.ts";

export async function handlesCardClick(t: TestContext) {
  const fake = new FakeLark();
  const channel = new FeishuChannel({ appId: "cli_0000000000000001", appSecret: "fixture" }, fake.deps);
  t.after(() => channel.stop());
  await channel.start(async () => {}, undefined, undefined, async action => {
    assert.equal(action.messageId, "om_demo");
    return { toast: { type: "info", content: "accepted" } };
  });
  const response = await fake.invoke(wireCardAction({ action: "demo" }, { messageId: "om_demo" }));
  assert.deepEqual(response, { toast: { type: "info", content: "accepted" } });
}

test("按钮点击携带原消息身份并返回回执", handlesCardClick);
```

**媒体测试的边界。** `tests/fakes/fake-lark.ts:34` 的 `im.v1` 仅提供部分客户端方法；`server/channel/feishu/feishu-channel.ts:103` 和 `:121` 需要的 `im.v1.messageResource.get` 和 `im.v1.file.create` 尚无替身。直接用它测下载或普通文件上传会在运行时访问 undefined，严格检查该 fake 也会报缺字段。测 MEDIA-01 时，在被测的窄客户端端口注入资源替身，断言消息 ID、key 和 type，每次请求返回新的 `Readable.from([...])`，记录流是否被二次取得或在超限时销毁。测 MEDIA-02 时给 file.create 注入捕获 data 的替身，分别返回 `{ file_key }`、`{ data: { file_key } }` 和缺键结果。需要整条 FeishuChannel 链路时，应先单独补齐共享 fake，再做集成测试。不要用类型断言掩盖缺项。

## 典型的「agent 式」写法

```ts
test("按钮回执", async () => {
  const action = { operatorOpenId: "owner", chatId: "chat", messageId: "om_demo" };
  const seen: string[] = [];
  const onClick = async (input: typeof action) => {
    seen.push(input.messageId);
    return { toast: { type: "info", content: "accepted" } };
  };
  const response = await onClick(action);
  assert.deepEqual(seen, ["om_demo"]);
  assert.equal(response.toast.content, "accepted");
});
```

- 该测试自己构造已经归一化的对象，再调用自己声明的 handler。
- 事件名拼错、context 字段移动甚至 channel 没有注册回调，它仍会通过。

## 要点清单

- [ ] 用 wire fixture 从入口投递
- [ ] 观察回执和副作用
- [ ] 清理 channel
- [ ] 另测未知事件或缺字段

## 来源

- [larksuite/node-sdk · dispatcher/__tests__/event.ts:62–88](https://github.com/larksuite/node-sdk/blob/4f69725bfb011a793ea58cd9f2d0af680f9c8f5e/dispatcher/__tests__/event.ts#L62-L88)，提交 `4f69725bfb01`，[MIT](https://github.com/larksuite/node-sdk/blob/4f69725bfb011a793ea58cd9f2d0af680f9c8f5e/LICENSE)
- [open-dingtalk/dingtalk-stream-sdk-nodejs · test/reconnect-mock.mjs:24–43](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/e7fe301d9afdcc1d62d2b7ffeba6fe7768b6489c/test/reconnect-mock.mjs#L24-L43)，提交 `e7fe301d9afd`，[MIT](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/e7fe301d9afdcc1d62d2b7ffeba6fe7768b6489c/LICENSE)

## 对应我们的代码

`tests/channel/card-action-channel.test.ts:25`（基线 d0f1f1c）。
