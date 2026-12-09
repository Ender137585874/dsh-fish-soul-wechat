/**
 * dsh-fish-soul — 设置面板「微信」页（client.wechat.js，按需加载的包内分块）
 *
 * 主面板 client.js 用 require.async("./client.wechat.js") 拿到 WechatPane；分块不能同步 require 主文件，
 * api / relTime / 控件（props.ui：照抄 dsh-ui-primitives 的 Switch / Button / Row / Group …）都由主面板传进来。
 *
 * 只按后端契约（lib/routes-wechat.js）取数，不自己造字段：
 *   GET  /wechat/state               配置（令牌打码）+ 连接状态 + 白名单候选项
 *   POST /wechat/config              提交配置的任意子集；accessToken 留空 = 不改
 *   POST /wechat/restart             重连微信桥
 *   GET  /wechat/targets?refresh=1   强制重新拉群和联系人
 *
 * 🔴 轮询只用主面板传进来的 startVisibleInterval（自动带可见性门控），不在这里写裸 setInterval：
 *    test/client-visibility-poll.mjs 会拦裸 setInterval（页面切走还在跑 = 白烧请求）。
 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.wechat.js",
	factory: (require) => {
		const react = require("react");
		const VOICE_MODES = [
			{ value: "text", label: "按她的标记（写 [语音] 才发语音）" },
			{ value: "voice", label: "全部发语音" },
			{ value: "both", label: "语音 + 文字各一遍" }
		];
		/** 白名单 / 名字都是「一行一个」。 */
		const lines = (v) => String(v ?? "").split(/\n+/).map((x) => x.trim()).filter(Boolean);
		/** 数字框被清空时别变成 0 —— 用服务端原值兜底。 */
		const num = (v, d) => (v === "" || v === null || v === undefined || !Number.isFinite(Number(v)) ? d : Number(v));

		function WechatPane({ api, notify, relTime, ui }) {
			const { h, Switch, Button, IconButton, State, Muted, Row, Group, Input, Num, Area, Secret, Seg, Check, Skeleton, useForm, useConfirm = () => [async () => true, null] } = ui;
			const [confirm, confirmNode] = useConfirm();
			const [data, setData] = react.useState(null);
			const [err, setErr] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const aliveRef = react.useRef(true);
			const load = react.useCallback(async () => {
				const r = await api("GET", "/wechat/state");
				if (!aliveRef.current) return;
				if (r?.ok) {
					setData(r);
					setErr("");
				} else {
					setErr(r?.error ?? "微信设置读取失败");
				}
			}, [api]);
			const startVisibleInterval = ui?.startVisibleInterval;
			react.useEffect(() => {
				aliveRef.current = true;
				// 连接状态会自己变，所以轮询；老宿主没有这个工具就只读一次。
				const stop = typeof startVisibleInterval === "function" ? startVisibleInterval(() => { void load(); }, 5000, { runNow: true }) : null;
				if (stop === null) void load();
				return () => {
					aliveRef.current = false;
					if (typeof stop === "function") stop();
				};
			}, [load, startVisibleInterval]);
			// hook 要放在下面任何早退 return 之前：data 从空到有值时 hook 数量必须恒定。
			const [form, setForm, patch] = useForm(data, () => {
				const c = data?.config ?? {};
				return {
					enabled: c.enabled === true,
					wsUrl: c.wsUrl ?? "",
					// 明文令牌一律空串起步：回显里只有掩码，填了才发。
					accessToken: "",
					masterUid: c.masterUid ?? "",
					allGroups: c.allGroups === true,
					groupAllowList: (c.groupAllowList ?? []).join("\n"),
					allFriends: c.allFriends === true,
					privateAllowList: (c.privateAllowList ?? []).join("\n"),
					mentionOnly: c.mentionOnly !== false,
					replyWindowMinutes: c.replyWindowMinutes ?? 120,
					followUpCount: c.followUpCount ?? 3,
					followUpSeconds: c.followUpSeconds ?? 120,
					followUpSmart: c.followUpSmart === true,
					callNames: (c.callNames ?? []).join("\n"),
					stickerSend: c.stickerSend !== false,
					ij: {
						enabled: c.interject?.enabled === true,
						// 后端存的是 0~1 的概率，面板按百分数填。
						chance: Math.round((c.interject?.chance ?? 0.05) * 100),
						cooldownMinutes: c.interject?.cooldownMinutes ?? 15,
						maxPerHour: c.interject?.maxPerHour ?? 3
					},
					voiceEnabled: c.voice?.enabled === true,
					voiceMode: VOICE_MODES.some((m) => m.value === c.voice?.mode) ? c.voice.mode : "text",
					voiceMin: c.voice?.minChars ?? 4,
					voiceMax: c.voice?.maxChars ?? 80
				};
			});
			if (!data) {
				if (!err) return typeof Skeleton === "function" ? Skeleton({ variant: "group", rows: 6 }) : null;
				return h("div", { className: "fs-notice", role: "alert" },
					h("b", null, "微信设置加载失败"),
					h("span", null, err),
					h("div", { style: { marginTop: "6px" } }, Button({ onClick: () => { void load(); } }, "重试")));
			}
			if (data.ok === false) {
				return h("div", { className: "fs-notice", role: "alert" },
					h("b", null, "微信设置加载失败"),
					data.error ? h("span", null, data.error) : null,
					h("div", { style: { marginTop: "6px" } }, Button({ onClick: () => { void load(); } }, "重试")));
			}
			if (!form) return typeof Skeleton === "function" ? Skeleton({ variant: "group", rows: 6 }) : null;

			const cfg = data.config ?? {};
			const ch = data.channel ?? {};
			const tg = data.targets ?? {};
			const ij = form.ij;

			const act = async (path, payload, okMsg, failMsg) => {
				setBusy(true);
				try {
					const r = await api("POST", path, payload);
					if (!r?.ok) {
						notify(r?.error ?? failMsg);
						return r;
					}
					// 后端每条接口都回整份状态，直接拿来刷新，省一次 GET。
					if (r?.config) setData(r);
					if (okMsg) notify(okMsg);
					return r;
				} finally {
					setBusy(false);
				}
			};
			const body = (next, p) => ({
				// ⚠️ enabled / wsUrl / accessToken 变一个后端就会重连微信桥，所以这三个只在真改了的时候带上，
				//    别让「改个白名单」也把连接重启一遍。
				...(p.enabled !== undefined ? { enabled: next.enabled === true } : {}),
				...(p.wsUrl !== undefined ? { wsUrl: String(next.wsUrl ?? "").trim() } : {}),
				...(p.accessToken !== undefined && String(next.accessToken ?? "").trim() !== "" ? { accessToken: String(next.accessToken).trim() } : {}),
				masterUid: String(next.masterUid ?? "").trim(),
				groupAllowList: lines(next.groupAllowList),
				allGroups: next.allGroups === true,
				privateAllowList: lines(next.privateAllowList),
				allFriends: next.allFriends === true,
				mentionOnly: next.mentionOnly === true,
				replyWindowMinutes: num(next.replyWindowMinutes, 120),
				followUpCount: num(next.followUpCount, 3),
				followUpSeconds: num(next.followUpSeconds, 120),
				followUpSmart: next.followUpSmart === true,
				callNames: lines(next.callNames),
				readImages: next.readImages !== false,
				stickerSend: next.stickerSend === true,
				voice: {
					enabled: next.voiceEnabled === true,
					mode: next.voiceMode,
					minChars: num(next.voiceMin, 4),
					maxChars: num(next.voiceMax, 80)
				},
				interject: {
					enabled: next.ij?.enabled === true,
					chance: num(next.ij?.chance, 5) / 100,
					cooldownMinutes: num(next.ij?.cooldownMinutes, 15),
					maxPerHour: num(next.ij?.maxPerHour, 3)
				}
			});
			const save = async (p = {}) => {
				const prev = form;
				const next = { ...form, ...p };
				setForm(next);
				const hadKey = String(next.accessToken ?? "") !== "";
				const r = await act("/wechat/config", body(next, p), null, "保存失败");
				if (r?.ok) {
					// 明文令牌不回显：发出去就清空输入框。
					if (hadKey) setForm((f) => (f ? { ...f, accessToken: "" } : f));
				} else {
					setForm(prev);
				}
				return r;
			};
			const bind = (name) => ({ value: form[name], onChange: (e) => patch({ [name]: e.target.value }), onBlur: () => { void save(); } });
			const sw = (label, checked, onChange) => Switch({ label, checked, onChange: (v) => { void onChange(v); } });
			const ijNum = (name, label, min, max) => Num({
				min, max, value: ij[name], "aria-label": label,
				onChange: (e) => patch({ ij: { ...ij, [name]: e.target.value } }),
				onBlur: () => { void save(); }
			});
			const refreshTargets = async () => {
				setBusy(true);
				try {
					const r = await api("GET", "/wechat/targets?refresh=1");
					if (!r?.ok) { notify(r?.error ?? "拉群和联系人失败"); return; }
					setData((d) => (d ? { ...d, targets: r.targets } : d));
					notify("已重新拉取群和联系人");
				} finally {
					setBusy(false);
				}
			};
			const restart = async () => {
				const ok = await confirm({ title: "重启微信连接", description: "会断开当前微信桥再重新握手，正在回的消息可能被打断。", confirmLabel: "重启" });
				if (ok) await act("/wechat/restart", {}, "已重启微信连接", "重启失败");
			};
			// 白名单勾选列表：候选项来自 targets，手动那栏还能一行一个补。
			const pickList = (field, items, emptyText) => {
				const chosen = lines(form[field]);
				if (items.length === 0) {
					return h("div", { className: "fs-list" }, h("div", { className: "fs-item" }, Muted(emptyText)));
				}
				return h("div", { className: "fs-list fs-wechat-pick" }, items.slice(0, 300).map((t) => {
					const id = String(t?.id ?? "");
					const name = String(t?.name ?? "") || id;
					const on = chosen.includes(id);
					return h("div", { className: "fs-item", key: id },
						Check({
							checked: on, hideLabel: true, label: `回 ${name}`, title: name,
							onChange: (v) => { void save({ [field]: (v ? [...chosen, id] : chosen.filter((x) => x !== id)).join("\n") }); }
						}),
						h("span", { className: "fs-item-main", title: `${name} · ${id}` }, name),
						h("span", { className: "fs-item-meta" }, id));
				}));
			};

			const connected = ch.connected === true;
			const status = form.enabled !== true ? State("idle", "未开启")
				: connected ? State("done", ch.nickname ? `${ch.nickname}${ch.selfId ? ` · ${ch.selfId}` : ""}` : (ch.selfId || "已连接"))
				: ch.lastError ? State("error", ch.lastError, undefined, true)
				: State("ongoing", "未连接，正在重试");
			const connectedAtText = connected && typeof ch.connectedAt === "number" && Number.isFinite(ch.connectedAt) ? relTime(ch.connectedAt, Date.now()) : "";

			return h(react.Fragment, null,
				Group({ title: "连接与身份" },
					Row({ title: "连接状态", meta: connectedAtText ? `连上 ${connectedAtText}` : null },
						status,
						ch.pending > 0 ? Muted(`${ch.pending} 条待发`) : null,
						Button({ variant: "primary", disabled: busy || form.enabled !== true, title: form.enabled === true ? undefined : "先打开「微信接入」", onClick: restart }, busy ? "处理中…" : "重启连接")),
					Row({ title: "微信接入", desc: "关掉后微信消息只记不回；打开会立刻重连一次" },
						sw("微信接入", form.enabled, (v) => save({ enabled: v }))),
					form.enabled ? Row({ title: "OneBot 地址", desc: "微信桥的 WebSocket 地址（OneBot v11 兼容），改了会重连" },
						Input({
							value: form.wsUrl, "aria-label": "OneBot 地址", placeholder: "ws://127.0.0.1:11229/ws",
							onChange: (e) => patch({ wsUrl: e.target.value }),
							// 地址没变就什么都不发：这个字段一变后端就会重连，别让点进来再点出去白断一次。
							onBlur: () => {
								const v = String(form.wsUrl ?? "").trim();
								if (v !== String(cfg.wsUrl ?? "").trim()) void save({ wsUrl: v });
							}
						})) : null,
					form.enabled ? Row({ title: "访问令牌", desc: "只显示掩码；留空表示不改，填了才会覆盖并重连" },
						h(Secret, {
							label: "访问令牌", value: form.accessToken,
							placeholder: cfg.hasAccessToken ? (cfg.accessTokenMasked || "已保存") : "粘贴访问令牌",
							onChange: (e) => patch({ accessToken: e.target.value }),
							onBlur: () => { if (form.accessToken !== "") void save({ accessToken: form.accessToken }); }
						})) : null,
					form.enabled ? Row({ title: "主人微信 id", desc: "填你自己的微信 id，只用来认主，不影响收发" },
						Input({ ...bind("masterUid"), "aria-label": "主人微信 id", placeholder: "wxid_…" })) : null,
					form.enabled ? Row({ title: "reader 取图地址", desc: "入站图片由本机 reader 服务取回；地址只读，要改得去后端配置", meta: cfg.readerBaseUrl || "未填" },
						cfg.readerConfigured ? State("done", "已就绪") : State("warning", "没配凭证，入站图片可能读不到")) : null,
					form.enabled && connected && ch.lastError ? Row({ title: "最近一次错误" }, State("warning", ch.lastError, undefined, true)) : null),
				Group({ title: "白名单", aside: IconButton("refresh", "重新拉取群和联系人", refreshTargets, { disabled: busy }) },
					Row({ title: "所有群", desc: "打开后任何群里被点名都回；关掉只回下面勾选的群" },
						sw("所有群", form.allGroups, (v) => save({ allGroups: v })),
						Muted(form.allGroups ? "任何群里都回" : "只回勾选的群")),
					form.allGroups ? null : Row({ title: "只回这些群", stack: true },
						pickList("groupAllowList", tg.groups ?? [], "微信桥还没拉到群列表，点右上角刷新试试"),
						Area({
							value: form.groupAllowList, "aria-label": "只回这些群", placeholder: "群 id，一行一个（上面勾选的也算）",
							onChange: (e) => patch({ groupAllowList: e.target.value }), onBlur: () => { void save(); }
						}),
						lines(form.groupAllowList).length === 0 ? State("warning", "名单是空的 = 群里只记不说", undefined, true) : null),
					Row({ title: "所有好友", desc: "关掉后只回下面勾选的私聊，主人始终回" },
						sw("所有好友", form.allFriends, (v) => save({ allFriends: v })),
						Muted(form.allFriends ? "任何好友的私聊都回" : "只回勾选的私聊")),
					form.allFriends ? null : Row({ title: "只回这些私聊", stack: true },
						pickList("privateAllowList", tg.privates ?? [], "微信桥还没拉到联系人，点右上角刷新试试"),
						Area({
							value: form.privateAllowList, "aria-label": "只回这些私聊", placeholder: "微信 id，一行一个（上面勾选的也算）",
							onChange: (e) => patch({ privateAllowList: e.target.value }), onBlur: () => { void save(); }
						}),
						lines(form.privateAllowList).length === 0 ? State("warning", "名单是空的 = 私聊只记不说（主人除外）", undefined, true) : null)),
				Group({ title: "回复策略" },
					Row({ title: "群里只回点名", desc: "只在她被 @ 或被叫名字时开口，没人叫就只看不说" },
						sw("群里只回点名", form.mentionOnly, (v) => save({ mentionOnly: v }))),
					Row({ title: "回复时限", desc: "断线补拉或重启后积压的老消息，超过这个时间只记进记忆、不回复" },
						Num({ min: 1, max: 1440, value: form.replyWindowMinutes, "aria-label": "回复时限", onChange: (e) => patch({ replyWindowMinutes: e.target.value }), onBlur: () => { void save(); } }),
						Muted("分钟")),
					Row({ title: "点名后连发几条" },
						Num({ min: 0, max: 8, value: form.followUpCount, "aria-label": "连发条数", onChange: (e) => patch({ followUpCount: e.target.value }), onBlur: () => { void save(); } }),
						Muted("条"),
						Num({ min: 0, max: 1800, value: form.followUpSeconds, "aria-label": "连发间隔", onChange: (e) => patch({ followUpSeconds: e.target.value }), onBlur: () => { void save(); } }),
						Muted("秒")),
					Row({ title: "智能收尾", desc: "她连续发的时候自己判断什么时候说完，不硬凑条数" },
						sw("智能收尾", form.followUpSmart, (v) => save({ followUpSmart: v }))),
					Row({ title: "叫她的名字", stack: true },
						Area({ ...bind("callNames"), "aria-label": "叫她的名字", placeholder: "她被叫的名字，每行一个；填了这些也算点名" }))),
				Group({ title: "图片与表情" },
					Row({ title: "看入站图片", desc: "别人发的图片会下载下来交给模型识图；关掉只留「[图片]」占位" },
						sw("看入站图片", form.readImages !== false, (v) => save({ readImages: v })),
						Muted(form.readImages === false ? "只看文字" : "会识图")),
					Row({ title: "发微信收藏表情", desc: "可以从她的微信收藏里挑表情发出去；关掉只发文字" },
						sw("发微信收藏表情", form.stickerSend, (v) => save({ stickerSend: v })),
						Muted(form.stickerSend ? "会发表情" : "只发文字")),
					Row({ title: "群里主动插话", desc: "没被点名时也可能自己插一句" },
						sw("群里主动插话", ij.enabled, (v) => save({ ij: { ...ij, enabled: v } }))),
					ij.enabled ? Row({ title: "插话概率" }, ijNum("chance", "插话概率", 0, 100), Muted("%")) : null,
					ij.enabled ? Row({ title: "说完一句后冷却" }, ijNum("cooldownMinutes", "插话冷却", 0, 1440), Muted("分钟")) : null,
					ij.enabled ? Row({ title: "每小时最多" }, ijNum("maxPerHour", "每小时最多", 0, 30), Muted("次")) : null),
				Group({ title: "语音回复" },
					Row({ title: "发语音", desc: "把回复转成微信语音条发出去；要后端配好 TTS 才有声" },
						sw("发语音", form.voiceEnabled, (v) => save({ voiceEnabled: v }))),
					form.voiceEnabled ? Row({ title: "模式" },
						h(Seg, { label: "语音模式", value: form.voiceMode, options: VOICE_MODES, onChange: (v) => { void save({ voiceMode: v }); } })) : null,
					form.voiceEnabled ? Row({ title: "字数范围", desc: "太短不值得发语音，太长还是发文字" },
						Num({ min: 0, max: 500, value: form.voiceMin, "aria-label": "最少字数", onChange: (e) => patch({ voiceMin: e.target.value }), onBlur: () => { void save(); } }),
						Muted("～"),
						Num({ min: 1, max: 2000, value: form.voiceMax, "aria-label": "最多字数", onChange: (e) => patch({ voiceMax: e.target.value }), onBlur: () => { void save(); } }),
						Muted("字")) : null),
				confirmNode);
		}

		return { WechatPane };
	}
});
