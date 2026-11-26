# 通过真实 dispatcher 投递夹具

ID `TEST-01` · 类别 测试 · 场景 为卡片回调增加字段或修改 SDK 事件归一化 · 难度 中

## 什么时候用

为卡片回调增加字段或修改 SDK 事件归一化。

## 地道写法

两个上游测试分别覆盖真实分发与网络边界。插件的 FakeLark 保留 SDK dispatcher，只替换网络和客户端。用嵌套 context 的 wire envelope 从注册入口触发，既断言传给 runtime 的身份，也断言平台拿到的回执。

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { FakeLark, wireCardAction } from "./tests/fakes/fake-lark.ts";
import { FeishuChannel } from "./server/channel/feishu/feishu-channel.ts";

test("按钮点击携带原消息身份并返回回执", async t => {
  const fake = new FakeLark();
  const channel = new FeishuChannel({ appId: "cli_0000000000000001", appSecret: "fixture" }, fake.deps);
  t.after(() => channel.stop());
  await channel.start(async () => {}, undefined, undefined, async action => {
    assert.equal(action.messageId, "om_demo");
    return { toast: { type: "info", content: "accepted" } };
  });
  const response = await fake.invoke(wireCardAction({ action: "demo" }, { messageId: "om_demo" }));
  assert.deepEqual(response, { toast: { type: "info", content: "accepted" } });
});
```

## 典型的「agent 式」写法

```ts
assert.deepEqual(await onClick(normalizedAction), expected);
```

它可以测试纯函数，却不会发现事件名注册错误、SDK 解包差异或回调没有返回 Promise。

## 要点清单

- [ ] 用 wire fixture 从入口投递
- [ ] 观察回执和副作用
- [ ] 清理 channel
- [ ] 另测未知事件或缺字段

## 来源

- [larksuite/node-sdk · dispatcher/__tests__/event.ts](https://github.com/larksuite/node-sdk/blob/4f69725bfb011a793ea58cd9f2d0af680f9c8f5e/dispatcher/__tests__/event.ts)，提交 `4f69725bfb01`，[MIT](https://github.com/larksuite/node-sdk/blob/4f69725bfb011a793ea58cd9f2d0af680f9c8f5e/LICENSE)
- [open-dingtalk/dingtalk-stream-sdk-nodejs · test/reconnect-mock.mjs](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/e7fe301d9afdcc1d62d2b7ffeba6fe7768b6489c/test/reconnect-mock.mjs)，提交 `e7fe301d9afd`，[MIT](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/e7fe301d9afdcc1d62d2b7ffeba6fe7768b6489c/LICENSE)

## 对应我们的代码

`tests/channel/card-action-channel.test.ts:25`（基线 d0f1f1c）。
