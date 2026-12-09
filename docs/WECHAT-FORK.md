# 微信渠道：实现与维护

本 fork 相对上游只多了一个「微信」渠道。这里记的是**维护者视角**的东西：链路怎么走、改过哪些文件、
怎么跟上游合并、出问题先看哪儿。用户配置步骤看根目录 `README.md` 和 `bridge/wechat-adapter/README.md`。

## 链路

```
微信客户端
   ⇅
agent-wechat（协议端：登录、收发、媒体下载）
   ⇅  /v1 HTTP + SSE
bridge/wechat-adapter（OneBot 11 服务端：事件翻译 + 动作实现）
   ⇅  OneBot 11 WebSocket
dsh-fish-soul（插件：只当自己连了个 OneBot 客户端）
```

和 QQ 的 `NapCat/Lagrange → SnowLuma → fish-soul` 完全同构。所以插件侧没有「微信协议」这回事，
只有 `wsUrl` + `accessToken` + 白名单。

## 端口

| 端口 | 谁监听 | 用途 |
| --- | --- | --- |
| `11229` | 适配器 | OneBot WebSocket（插件连这个） |
| `11230` | 适配器 | 媒体端点 `GET /media/<assetId>`，插件取图片 / 语音字节 |
| `6174` | agent-wechat | 它的本地 `/v1` API（适配器连这个） |

## 插件侧关键实现

- `lib/channels/wechat.js`：OneBot 11 反向 WS 客户端。入站把 `image` / `record` / `file` 段归一成
  `wechat:` / `wechat-group:` 通道消息；出站把 OneBot 段原样交给后端（文字、图片、语音、收藏表情）。
- `lib/gateway-media.js`：`downloadInboundImage` 认 http 媒体地址（本机回环专用放行）；`sendWechat`
  按段处理 —— `[语音]` 开头走 TTS 合成后发 `record` 段，`[表情名]` 发收藏表情，其余发文字。
- `lib/gateway.js`：`hearVoice` 对微信同样生效（语音转写走 STT），入站图片走视觉。
- `lib/routes-wechat.js` + `lib/client.wechat.js`：设置页「平台 → 微信」的读写接口与界面。

## 语音为什么在插件侧合成

agent-wechat 只负责把音频字节发出去，不做 TTS。适配器把 `get_voice_capability` 回成
`{ voice: true, mode: "record" }`，插件看到 `mode: "record"` 就用「声音」设置里那套 TTS 合成，
再把音频以 `record` 段发过来。所以**音色在插件的「声音」里配**，不在微信客户端里配。

## id 算法（别动）

```js
id = sha256(值) 前 8 字节 % 2147483647 + 1
```

- 私聊：`sha256(wxid)`
- 群：`sha256(群显示名去掉末尾 " (1)" 这类后缀)`
- 群成员：`sha256("wechat-member:" + wxid)`

换算法 = 白名单里的 id 全部失效。数字 id 不可逆，所以适配器把 `id ↔ 会话` 存进
`bridge/wechat-adapter/state/targets.json`；没收到过消息、`/contacts` 里也没有的人发不出去。

## 跟上游合并

见 `docs/FORK-FILES.md` 顶部的说明：`scripts\port-upstream.ps1` 按那张表做三方合并，
上游不发 npm 时用 `scripts\fetch-upstream-zip.ps1`。**新增/删除改动文件后要同步更新那张表**，
否则合并会漏文件。

已知噪音：`test/check-commit-author.mjs` 会因为本 fork 的提交作者邮箱不是真实域名而失败，
它只是上游的 CI 卫生检查，跳过即可：

```powershell
node test/parallel.mjs 4 --skip "douyin|browser|commit-author"
```

## 出问题先看哪里

| 现象 | 先看 |
| --- | --- |
| 插件显示「未连接，正在重试」 | 适配器日志 `bridge/wechat-adapter/state/adapter.log` 有没有 `[onebot] 客户端接入` |
| 收不到消息 | 日志里有没有 `[event] 私聊/群 <id> 收到一条 [text+image]`；没有就是 agent-wechat 没推事件 |
| 图片 / 语音看不见听不到 | 日志有没有 `[media] 下发 …<字节数>`；有则是插件侧取字节失败，看插件日志 |
| 发出去了对方没收到 | 日志里 `[send]` 之后的 job 状态（`accepted` / `rejected`） |
| 白名单候选只有 id 没名字 | 适配器每 5 分钟重拉一次联系人；点设置页「重新拉取」可立刻刷新 |
