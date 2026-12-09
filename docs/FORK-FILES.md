# 本 fork 相对上游改了哪些文件

> 这是 `scripts\port-upstream.ps1` 的**输入清单**：脚本只对下表里「状态 = 已改动」的行做三方合并。
> 加/删改动文件后，记得同步更新这张表，否则合并会漏文件（或把不该覆盖的文件覆盖掉）。
>
> 表格格式有约定：**第 1 列是反引号包起来的仓库相对路径（正斜杠），第 2 列写「新增」或「修改」**，
> 第 3 列是状态（`已改动` / `计划中`），第 4 列是说明。含「计划中」的行会被脚本跳过。
>
> 想核对清单有没有漏（根提交 = 上游原样导入那次）：
> `git diff --name-status $(git rev-list --max-parents=0 HEAD) HEAD`
>
> 注意：`port-upstream.ps1` 的上游内容来自 `npm pack`，而 npm 包只打包 `lib\` 和 `cordis.patch.yml`
> （见 `package.json` 的 `files`）。所以 `test\*.mjs` 这类上游文件在包里查不到，脚本会跳过并提示你改用
> `scripts\fetch-upstream-zip.ps1` 手工对照 —— 这是预期行为，不是漏文件。

## 改动清单

| 文件 | 类型 | 状态 | 说明 |
| --- | --- | --- | --- |
| `lib/channels/wechat.js` | 新增 | 已改动 | 微信渠道本体：OneBot 11 反向 WS 客户端（连/断/重连、`call(action)` 调用后端），入站事件归一、从媒体端点取图与语音、`send`/`sendText`/`sendSticker`、`voiceCapability`/`sendVoiceText`、`targets` 拉群与联系人给白名单用 |
| `lib/client.wechat.js` | 新增 | 已改动 | 设置面板「平台 → 微信」页（按需加载分块 `WechatPane`）：连接参数、白名单勾选、回复策略、图片/表情、语音 |
| `lib/routes-wechat.js` | 新增 | 已改动 | 微信设置接口：`GET /wechat/state`、`POST /wechat/config`、`POST /wechat/restart`、`GET /wechat/targets` |
| `lib/gateway.js` | 修改 | 已改动 | 新增 `SOURCE_WECHAT` 来源标签、`onWechatEvent` 入站入口、`wechatCfg()` 配置归一、`masterOf()` 按平台认主人；会话列表/标题/`platformOf` 认识 `wechat:` 与 `wechat-group:` |
| `lib/gateway-media.js` | 修改 | 已改动 | `downloadInboundImage` 按来源分流（`wxmedia://image/<64hex>` 与 http 媒体地址走微信渠道取字节，其余平台原样）；新增 `sendWechat`（按空行拆条连发、`[语音]` 段走 TTS、单独一段 `[表情名]` 发收藏表情）与 `findWechatSticker` |
| `lib/gateway-util.js` | 修改 | 已改动 | `normalizeMessageEvent` 增加 `platform` / `channelIdOf` 选项，让同一个 OneBot 事件能落到 `wechat:<id>` / `wechat-group:<id>` 通道 |
| `lib/gateway-session.js` | 修改 | 已改动 | 微信会话判定：`wechat` 私聊的主人判定、`wechat` / `wechat-group` 两种 kind 的 chatType 与会话标题 |
| `lib/gateway-dispatch.js` | 修改 | 已改动 | 分发时按平台取主人 id（微信取 `wechat.masterUid`）、把来源标成 `fish-soul/wechat` |
| `lib/channels/onebot.js` | 修改 | 已改动 | 把 OneBot 事件归一化/发送逻辑抽出可复用，供微信渠道共用（QQ 行为不变） |
| `lib/db.js` | 修改 | 已改动 | `person.wechat_uid` 迁移 + 唯一索引、`findPersonByWechat`、`resolveOrCreateWechatPerson`（主人微信 id → `canonical_id='master'`，和 QQ 共用一份记忆） |
| `lib/index.js` | 修改 | 已改动 | 启动时创建 `WeChatChannel`、注入 gateway/soul、`wechat.enabled` 时 start/stop；新增 `soul.resolveWechatPerson`；提示词里补「微信私聊/微信群」的场合描述 |
| `lib/routes.js` | 修改 | 已改动 | 设置页读配置时回显 `wechat.*` 段，并把 `/wechat/*` 分发到 `routes-wechat.js`（注意别把它改成反向 import，会成环） |
| `lib/config-schema.js` | 修改 | 已改动 | 新增 `wechat.*` 配置项：`enabled` / `wsUrl` / `accessToken` / `reader*` / `masterUid` / 群与好友白名单 / 跟话 / 点名才回 / 入站图片 / 收藏表情 / 语音回复 / 插话 |
| `lib/client.js` | 修改 | 已改动 | 「平台」页签加「微信」子页（`TAB_KEYS.wechat = "微"`、`channels` 分组加 `["wechat", "微信"]`、按需加载 `client.wechat.js`） |
| `lib/client.models.js` | 修改 | 已改动 | 模型 id 也参与 MiniMax 判定（`MiniMax-Speech` / `speech-2.x` / `asr-` / `minimax-` 前缀），用中转地址时不至于认错请求格式 |
| `lib/voice.js` | 修改 | 已改动 | 认 MiniMax 新模型命名；音色 id 校验放宽（原来是纯英文数字白名单，会误杀 `Chinese (Mandarin)_Warm_Girl` 这类真 voice_id） |
| `lib/panel.css` | 修改 | 已改动 | `.fs-wechat-pick`：微信白名单勾选列表的滚动样式 |
| `test/client-lint.mjs` | 修改 | 已改动 | 允许新的 `client.wechat.js` 分块通过 lint；平台子页签断言加上「微信」 |
| `test/reply-window.mjs` | 修改 | 已改动 | `config-schema.js` 里现在有 QQ + 微信两行 `replyWindowMinutes`，断言从 1 改成 2 |
| `.github/workflows/release.yml` | 修改 | 已改动 | fork 不发 npm：`release` job 加 `if: github.repository == 'Britneycode/dsh-fish-soul'`，其余（含本地发版链路）原样保留 |

## 不需要合并、但 fork 里独有的文件

这些是运维/文档，上游没有，`port-upstream.ps1` 不碰、`fetch-upstream-zip.ps1` 也不会覆盖：

- `deploy.ps1` —— 把 fork 装进 DSH profile（junction 或复制）
- `rollback.ps1` —— 退回 npm 原版
- `scripts\port-upstream.ps1` —— 上游 npm 发版后的三方合并
- `scripts\fetch-upstream-zip.ps1` —— 上游不发 npm 时用 codeload zip 手工更新
- `docs\FORK-FILES.md`（本文件）、`docs\WECHAT-FORK.md`
- `bridge\wechat-agent\` —— 早期桥接补丁，已从本仓库移除（改用 `bridge\wechat-adapter`）。
- `bridge\wechat-adapter\` —— 微信版 OneBot 门面（对应 QQ 的 SnowLuma）：把 agent-wechat 的 `/v1`
  事件翻成 OneBot 11，让 fish-soul 不认识微信也能用。见 `bridge\wechat-adapter\README.md`。

## 每次跟上游之后要做的事

1. 跑 `npm test`（至少 `node test\check-test-chain.mjs`）；
2. 手工过一遍接缝：`onWechatEvent` 是否还挂在 `gateway` 实例上、`dispatch` 的分支是否还认 `wechat`、
   `routes.js` 里 `/wechat/*` 的分发是否还在、`client.js` 的页签表有没有被上游覆盖；
3. 升级 `package.json` 的 `version` 与文档里的版本号；
4. `git commit`，再 `.\deploy.ps1` 并手动重启 DSH。
