# wechat-adapter —— 微信版「SnowLuma」

QQ 那边的分工是 **NapCat / Lagrange（协议端）→ SnowLuma（OneBot 实现）→ fish-soul（OneBot 客户端）**。
微信这边照同一套分工：

| 层 | QQ | 微信 |
| --- | --- | --- |
| 协议端 | NapCat / Lagrange | [agent-wechat](https://github.com/thisnick/agent-wechat)（登微信、收发消息） |
| OneBot 实现 | SnowLuma | **本目录（wechat-adapter）** |
| 使用方 | dsh-fish-soul | dsh-fish-soul（一模一样，它只当自己连了个 OneBot） |

也就是说：**fish-soul 完全不知道微信的存在**，只认得 OneBot 11；接哪个后端只是「地址 + 令牌」不一样。

## 能力

| 方向 | 文字 | 图片 | 收藏表情 | 语音 | 文件 |
| --- | --- | --- | --- | --- | --- |
| 收（微信 → fish-soul） | ✅ | ✅ http 媒体地址 | ✅ | ✅ http 媒体地址（fish-soul 自己转写） | ✅ 只给名字/大小 |
| 发（fish-soul → 微信） | ✅ | ✅ | ✅ | ✅ 走 `record` 段（fish-soul 本地合成） | ❌ agent-wechat 没有文件发送通道 |

语音为什么是「fish-soul 合成」：agent-wechat 只负责把音频字节发出去，不做 TTS。
所以本适配器把 `get_voice_capability` 回成 `{ voice: true, mode: "record" }`，
fish-soul 看到 `mode: "record"` 就用自己那套 TTS 合成，再用 `record` 段发过来。

## 一、装 agent-wechat 并登录

1. 装 `AgentWechat-v4.2.0-windows-x64-setup.exe`，启动它。
2. 在它的界面里**扫码登录**微信。⚠️ 同一个微信号同一时间只能登一个客户端，
   登录它之前先把其它登录着同一个号的微信客户端 / hook 工具退出，否则会互相顶下线。
3. 在它的设置里找到 **API / 本地服务**：
   - 记下 **baseUrl**（默认形如 `http://127.0.0.1:6174/v1`）
   - 记下 **访问令牌（token）**
   - 记下 **账号 id（accountId）**（登录后才有，形如 `wxid_xxx_ab12`）

> 这三个值只在本机用，别贴到聊天记录或仓库里。

## 二、配置并启动

```powershell
cd "<仓库>\bridge\wechat-adapter"
npm install
copy config.example.json config.json
# 编辑 config.json：native.baseUrl / native.token / native.accountId
npm start
```

起来之后应该看到：

```
[native] 微信已就绪：<昵称>（OneBot self_id=123456789，守护进程 4.2.0）
[media] 媒体端点 http://127.0.0.1:11230/media/<assetId>
[onebot] 等在 ws://127.0.0.1:11229 上（fish-soul 的「OneBot 地址」填这个）
[native] 联系人 123 个，新增私聊对照 118 条
```

## 三、fish-soul 那边怎么填

设置页「平台 → 微信」：

| 项 | 填什么 |
| --- | --- |
| 微信接入 | 打开 |
| OneBot 地址 | `ws://127.0.0.1:11229` |
| OneBot 令牌 | 和 `config.json` 里的 `onebot.accessToken` 一致（没设就留空） |
| 白名单 | 点「重新拉取」，从列表里勾人 / 勾群（id 就是 OneBot 数字 id） |
| 语音回复 | 想发语音就打开，并保证「声音」那组 TTS 配好了 |

`reader*` 那几项是给「自带 reader 接口的旧桥接端」留的，用本适配器时**不用填**：
图片和语音都通过本适配器的 http 媒体端点走，插件不再单独找 reader。

## 四、配置项

| 键 | 说明 |
| --- | --- |
| `native.baseUrl` | agent-wechat 的 `/v1` 地址 |
| `native.token` | 访问令牌 |
| `native.accountId` | 登录后的账号 id |
| `onebot.host` / `onebot.port` | 监听给 fish-soul 连的 WebSocket（默认 11229） |
| `onebot.accessToken` | 连进来要带的令牌，空 = 不校验（只监听 127.0.0.1 时可以留空） |
| `media.host` / `media.port` | 给 fish-soul 取图片 / 语音的 http 端点（默认 11230） |
| `media.token` | 媒体端点的 `?token=`，空 = 不校验 |
| `state.cursorFile` | 事件游标（断线重放要用它，别删） |
| `state.targetsFile` | 数字 id ↔ 微信会话的对照表（删了就要等对方再说话才能发） |
| `log.level` | `error` / `warn` / `info` / `debug` |

## 五、它是怎么翻的

- **事件**：`/v1/events/stream`（SSE，带游标可重放）→ `message.committed` → 取消息详情 →
  `/v1/messages/{id}` 里的 `media[]` 转成 OneBot 的 `image` / `record` / `file` 段，
  图片和语音给的是本适配器的 `http://…/media/<assetId>`，fish-soul 直接下载。
- **id**：固定算法 —— `sha256(值) 前 8 字节 % 2147483647 + 1`；
  私聊用 `wxid`，群用**群显示名的哈希**（去掉末尾 ` (1)` 这类重名后缀），群成员用 `sha256('wechat-member:'+wxid)`。
  🔴 换算法 = 白名单全失效，别动。
- **发消息**：OneBot 的 `message` 段 → 文本走 `/v1/sends`（`{threadId,text}`），
  图片 / 语音先 `/v1/uploads` 传字节再 `/v1/sends`（`{kind,sourceId}`），表情走 `{kind:'sticker',source:{kind:'saved',stickerId}}`。
  同一个会话串行发，不会出现图片跑到文字前面的情况。
- **表情 id**：原生是 32 位十六进制，fish-soul 那套要求 64 位；
  适配器先补一段哈希把长度凑够，发送时再截回 32 位 —— 两边都不用改。

## 六、已知限制

- **群 id 是群名的哈希**：群改名 = id 变 = 白名单里那个群要重勾一次。
- **必须先有对照**：没收到过某人的消息、`/contacts` 里也没有他，就发不出去（动作里只有数字 id，哈希不可逆）。
  启动时会把联系人拉一遍写进 `state/targets.json`，之后靠消息补充。
- **发不了文件**：agent-wechat 的发送只认图片 / 语音 / 视频。
- **@ 会折进文字**：WeChat 的 @ 没有一一对应的 OneBot 表达，本适配器把 `@某人` 当普通文字拼进去。
- **自己发的消息不回灌**：`direction === 'outgoing'` 的事件直接丢掉（否则 fish-soul 会当成别人说的）。
- 语音音色在 **fish-soul 的「声音」设置**里配（因为合成在 fish-soul 侧）。

## 七、换后端 / 停用

适配器只是「OneBot 11 服务端」这一层的实现，插件那边只认地址和令牌，所以：

1. 换一个 OneBot 实现（别的微信协议端、甚至 QQ 的 NapCat）＝ 在插件「平台 → 微信」里改 OneBot 地址 + 令牌，
   代码一行都不用动。
2. 只想停用微信 ＝ 关掉本适配器，或者把插件「微信」页的「微信接入」关掉（消息只记不回）。

## 八、自测

```powershell
cd "<仓库>\bridge\wechat-adapter"
npm test
```

覆盖：id 算法与事件形状（对齐插件侧 `normalizeMessageEvent`）、对照表落盘、OneBot 门面（接入 / 动作回执 / 广播 / 令牌）、
媒体端点、agent-wechat 客户端（鉴权 / SSE 游标 / 幂等发送 / 媒体三步）。
