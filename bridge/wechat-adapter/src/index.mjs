#!/usr/bin/env node
/**
 * index.mjs —— 微信版的「SnowLuma」：把 agent-wechat 的 /v1 接口翻译成 OneBot 11。
 *
 * 分工和 QQ 那边一样：
 *   agent-wechat  负责登微信、收消息、发消息（协议端，相当于 NapCat/Lagrange）
 *   本进程        负责把它翻成 OneBot 11（相当于 SnowLuma 那层 OneBot 实现）
 *   dsh-fish-soul 只当 OneBot 客户端连过来，不认识微信（相当于 AstrBot）
 *
 * 跑起来：
 *   npm install
 *   copy config.example.json config.json      # 填 token / accountId
 *   npm start
 *
 * 事件流是 SSE，带游标可重放：断线重连会把漏掉的补上，所以游标必须落盘（state/event-cursor.json）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { NativeClient } from './native-client.mjs';
import { createMediaServer } from './media-server.mjs';
import { createOneBotServer } from './onebot-server.mjs';
import { TargetBook } from './targets.mjs';
import { onebotId, conversationId, toOneBotEvent, toNativeSteps, mediaRefKind } from './mapper.mjs';

const HOME = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = '0.1.0';
const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

/** 各类附件的大小上限（和 fish-soul 侧一致；超了就拒，别把内存吃光）。 */
const LIMIT = { image: 10 * 1024 * 1024, sticker: 10 * 1024 * 1024, voice: 25 * 1024 * 1024, file: 100 * 1024 * 1024 };

/** 附件类型 → Content-Type（事件里的 file 地址带上它，免得下游猜）。 */
const CONTENT_TYPE = {
	image: 'image/jpeg',
	sticker: 'image/gif',
	voice: 'audio/wav',
	file: 'application/octet-stream'
};

const EXT_TYPE = {
	'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
	'.silk': 'audio/silk', '.amr': 'audio/amr', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
	'.pdf': 'application/pdf', '.txt': 'text/plain'
};

function makeLogger(level = 'info', file = '') {
	const floor = LEVELS[level] ?? LEVELS.info;
	// 后台跑（没有控制台）时也要留证据：配了 log.file 就同时写文件。
	let stream = null;
	if (file !== '') {
		try {
			mkdirSync(dirname(file), { recursive: true });
			stream = createWriteStream(file, { flags: 'a' });
		} catch { stream = null; }
	}
	const emit = (name, args) => {
		if (LEVELS[name] > floor) return;
		const line = `${new Date().toISOString()} [${name}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
		(LEVELS[name] <= LEVELS.warn ? console.error : console.log)(line);
		if (stream !== null) stream.write(`${line}\n`);
	};
	return {
		error: (...a) => emit('error', a),
		warn: (...a) => emit('warn', a),
		info: (...a) => emit('info', a),
		debug: (...a) => emit('debug', a)
	};
}

/** 读配置：`--config <路径>` 优先，其次 ./config.json，缺的字段补默认值。 */
function loadConfig(argv) {
	let file = join(HOME, 'config.json');
	const i = argv.indexOf('--config');
	if (i >= 0 && typeof argv[i + 1] === 'string') file = resolve(argv[i + 1]);
	const raw = existsSync(file)
		? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
		: {};
	const cfg = {
		native: { baseUrl: 'http://127.0.0.1:6174/v1', token: '', accountId: '', timeoutMs: 20000, ...raw.native },
		onebot: { host: '127.0.0.1', port: 11229, accessToken: '', ...raw.onebot },
		media: { host: '127.0.0.1', port: 11230, token: '', ...raw.media },
		state: { cursorFile: 'state/event-cursor.json', targetsFile: 'state/targets.json', ...raw.state },
		log: { level: 'info', ...raw.log }
	};
	if (!cfg.native.token || !cfg.native.accountId) {
		throw new Error(`缺少 agent-wechat 的 token / accountId：请编辑 ${file}（参考 config.example.json）`);
	}
	return { cfg, file };
}

/** 配置里的相对路径按适配器目录算，不按当前工作目录算。 */
const atHome = (p) => (isAbsolute(p) ? p : join(HOME, p));


class Bridge {
	constructor(cfg, log) {
		this.cfg = cfg;
		this.log = log;
		this.client = new NativeClient({
			baseUrl: cfg.native.baseUrl,
			token: cfg.native.token,
			accountId: cfg.native.accountId,
			timeoutMs: cfg.native.timeoutMs
		});
		this.book = new TargetBook(atHome(cfg.state.targetsFile), log);
		this.cursorFile = atHome(cfg.state.cursorFile);
		this.cursor = this.readCursor();
		/** threadId → 群名（群 id 是群名的哈希，必须拿到名字才算得出来） */
		this.groupNames = new Map();
		/** threadId → 昵称（私聊标题 / 群成员昵称） */
		this.names = new Map();
		/** assetId → {messageId, itemId, kind}：媒体按需下载要用它 */
		this.assets = new Map();
		/** 我们自己发出去的 message_id（sha256）→ 原生 serverId，用于引用回复 */
		this.quotes = new Map();
		/** 已经处理过的原生消息 id（事件重放时去重） */
		this.seen = new Map();
		this.selfId = 0;
		this.nickname = '微信';
		this.ready = false;
		this.stopping = false;
		this.abort = null;
		this.sends = new Map();
	}

	// ---- 游标 ----

	readCursor() {
		try {
			const j = JSON.parse(readFileSync(this.cursorFile, 'utf8').replace(/^\uFEFF/, ''));
			return String(j?.cursor ?? '');
		} catch {
			return '';
		}
	}

	commit(cursor) {
		if (cursor === undefined || cursor === null || String(cursor) === '') return;
		const next = String(cursor);
		if (next === this.cursor) return;
		this.cursor = next;
		try {
			mkdirSync(dirname(this.cursorFile), { recursive: true });
			writeFileSync(this.cursorFile, JSON.stringify({ version: 1, cursor: next }, null, '\t'));
		} catch (error) {
			this.log.warn(`[state] 游标写不进去（下次会重复处理这段事件）：${error?.message ?? error}`);
		}
	}

	// ---- 启动 ----

	async start() {
		await this.waitLogin();
		// 两个小服务都只认 `(level, msg)` 形式的日志函数，这里把结构化 logger 包一层。
		const emit = (level, msg) => this.log[level]?.(msg);
		this.media = createMediaServer({
			host: this.cfg.media.host,
			port: this.cfg.media.port,
			token: this.cfg.media.token,
			fetchBytes: (assetId) => this.fetchAsset(assetId),
			log: emit
		});
		await this.media.listen();
		this.onebot = createOneBotServer({
			host: this.cfg.onebot.host,
			port: this.cfg.onebot.port,
			accessToken: this.cfg.onebot.accessToken,
			selfIdOf: () => this.selfId,
			onAction: (action, params) => this.onAction(action, params),
			log: emit
		});
		this.log.info(`[onebot] 等在 ws://${this.cfg.onebot.host}:${this.cfg.onebot.port} 上（fish-soul 的「OneBot 地址」填这个）`);
		await this.primeCursor();
		await this.loadContacts();
		this.ready = true;
		void this.consume();
	}

	/** 首次启动没有游标文件：直接对齐到「现在」，不补历史消息（否则会把几个月前的记录全灌给 fish-soul）。 */
	async primeCursor() {
		if (this.cursor !== '') return;
		try {
			const latest = await this.client.latestCursor();
			if (latest !== '') {
				this.commit(latest);
				this.log.info(`[native] 首次启动，从当前游标 ${latest} 开始（不补历史消息）`);
			}
		} catch (error) {
			this.log.warn(`[native] 取当前游标失败（会从最早的历史开始补）：${error?.message ?? error}`);
		}
	}

	/** 等 agent-wechat 起来并且微信已登录；没登录就每隔一会儿提醒一次。 */
	async waitLogin() {
		let warned = 0;
		for (;;) {
			let status = null;
			let account = null;
			try {
				status = await this.client.status();
				account = await this.client.account().catch(() => null);
			} catch (error) {
				if (warned === 0 || Date.now() - warned > 60_000) {
					warned = Date.now();
					this.log.warn(`[native] 连不上 agent-wechat（${this.cfg.native.baseUrl}）：${error?.message ?? error}；确认桌面端在运行、token 正确`);
				}
				await sleep(15_000);
				continue;
			}
			const auth = String(account?.authentication ?? account?.auth ?? '');
			const loggedIn = account?.authenticated === true || auth.toLowerCase() === 'authenticated';
			if (!loggedIn) {
				if (warned === 0 || Date.now() - warned > 60_000) {
					warned = Date.now();
					this.log.warn(`[native] agent-wechat 在线但微信没登录（authenticated=${account?.authenticated === true}）——请在桌面端点「登录」扫码`);
				}
				await sleep(15_000);
				continue;
			}
			const identity = String(account?.ownUsername ?? account?.threadId ?? account?.wxid ?? account?.username ?? this.cfg.native.accountId);
			this.selfId = onebotId(identity);
			this.nickname = String(account?.displayName ?? account?.nickname ?? account?.name ?? account?.ownUsername ?? '微信');
			this.log.info(`[native] 微信已就绪：${this.nickname}（OneBot self_id=${this.selfId}，守护进程 ${String(status?.version?.version ?? status?.version ?? '?')}）`);
			return;
		}
	}

	/** 拉一遍联系人和群，把数字 id ↔ threadId 的对照表先填上（不然收得到但发不出去）。 */
	async loadContacts() {
		let list = [];
		try {
			// 服务端 limit 上限是 200，多了直接 400；翻页最多 5 页，一般一页就够。
			let cursor;
			for (let page = 0; page < 5; page++) {
				const r = await this.client.contacts({ limit: 200, cursor });
				for (const item of Array.isArray(r?.items) ? r.items : []) list.push(item);
				cursor = typeof r?.nextCursor === 'string' ? r.nextCursor : '';
				if (cursor === '') break;
			}
		} catch (error) {
			this.log.warn(`[native] 拉联系人失败（不影响收发，只是白名单候选会少）：${error?.message ?? error}`);
			return;
		}
		let changed = 0;
		for (const item of list) {
			const threadId = String(item?.threadId ?? item?.username ?? item?.id ?? '');
			if (threadId === '') continue;
			const name = String(item?.remark ?? item?.displayName ?? item?.nickname ?? item?.name ?? '') || threadId;
			this.names.set(threadId, name);
			if (threadId.includes('@chatroom')) continue; // 群名另取（要干净名字）
			if (this.book.rememberPrivate(onebotId(threadId), threadId, name)) changed++;
		}
		// 群也要先记住：群 id 是群名的哈希，等第一条消息再算会和白名单对不上。
		try {
			const g = await this.client.groups({ limit: 200 });
			for (const item of Array.isArray(g?.items) ? g.items : []) {
				const threadId = String(item?.roomId ?? item?.id ?? '');
				if (threadId === '') continue;
				const name = String(item?.displayName ?? item?.name ?? '') || threadId;
				this.groupNames.set(threadId, name);
				if (this.book.rememberGroup(conversationId(threadId, name), threadId, name)) changed++;
			}
		} catch (error) {
			this.log.warn(`[native] 拉群列表失败（群消息来了会再补）：${error?.message ?? error}`);
		}
		if (changed > 0) this.book.save();
		this.log.info(`[native] 联系人 ${list.length} 个，新增私聊对照 ${changed} 条`);
		// 刚登录时联系人可能只有 id（名字还没同步过来）：每 5 分钟再对一遍，直到都拿到真名，
		// 否则设置页的白名单候选永远显示 wxid。
		this.nameTimer ??= setInterval(() => void this.loadContacts().catch(() => {}), 300_000);
		this.nameTimer.unref?.();
	}

	// ---- 事件 ----

	/**
	 * 消费 SSE 事件流。
	 *
	 * subscribeEvents 内部自己会重连、退避、心跳超时重连，我们只需等 done：
	 * 正常情况下它只在 stop 后 resolve；reject 说明是游标过期（410）这类不可恢复的错。
	 */
	async consume() {
		this.abort = new AbortController();
		const handle = this.client.subscribeEvents({
			after: this.cursor === '' ? '0' : this.cursor,
			// 处理完这一帧才提交游标：中途失败就重连重放，宁可重复也不丢。
			onEvent: async (event) => {
				try {
					await this.onEvent(event);
				} catch (error) {
					this.log.warn(`[event] 处理失败（跳过这一帧）：${error?.message ?? error}`);
				}
				return true;
			},
			onError: (error) => this.log.warn(`[sse] ${error?.message ?? error}`),
			signal: this.abort.signal
		});
		this.handle = handle;
		try {
			await handle.done;
		} catch (error) {
			if (this.stopping) return;
			this.log.error(`[sse] 事件流停了：${error?.message ?? error}（游标 ${this.cursor}；这一帧可能被服务端丢掉了，需要重启适配器）`);
			this.ready = false;
		}
	}

	async onEvent(event) {
		const kind = String(event?.kind ?? event?.type ?? '');
		const data = event?.data ?? {};
		if (kind === 'message.committed') {
			await this.onMessage(data.messageId ?? data.id, data.threadId);
		} else if (kind === 'message.updated' && data.change === 'file_upload_completed') {
			await this.onMessage(data.messageId ?? data.id, data.threadId);
		} else if (kind === 'message.recalled') {
			this.log.debug(`[event] 撤回：${data.messageId ?? data.serverId ?? ''}`);
		} else if (kind === 'account.updated') {
			const auth = String(data.authentication ?? '').toLowerCase();
			if (auth === 'logged_out' || auth === 'saved_unvalidated') {
				this.log.warn(`[native] 微信掉线了（${auth}）——请在 agent-wechat 里重新登录`);
				this.ready = false;
			}
		}
		// 未知事件也推进游标：不然重连后会一直卡在它上面。
		this.commit(event?.cursor);
	}

	async onMessage(messageId, threadIdHint) {
		const id = String(messageId ?? '');
		if (id === '') return;
		if (this.seen.has(id)) return;
		this.remember(id);
		let message = null;
		try {
			message = await this.client.message(id);
		} catch (error) {
			this.log.warn(`[event] 取消息 ${id} 失败：${error?.message ?? error}`);
			return;
		}
		if (!message || String(message.id ?? '') !== id) return;
		const threadId = String(message.threadId ?? threadIdHint ?? '');
		if (threadId === '') return;
		const group = threadId.includes('@chatroom');
		await this.ensureMedia(message);
		if (group) {
			// 群 id 是群名的哈希：先取名字，否则算出来的 id 会和后来的不一致。
			const name = await this.groupNameOf(threadId);
			this.book.rememberGroup(conversationId(threadId, name), threadId, name);
		} else {
			this.book.rememberPrivate(onebotId(threadId), threadId, this.names.get(threadId) ?? '');
		}
		this.book.save();
		for (const asset of Array.isArray(message.media) ? message.media : []) {
			const assetId = String(asset?.id ?? '');
			if (assetId !== '') {
				this.assets.set(assetId, {
					messageId: id,
					itemId: String(asset.itemId ?? assetId),
					kind: String(asset.kind ?? ''),
					contentType: String(asset.contentType ?? '')
				});
				this.trim(this.assets, 400);
			}
		}
		const event = toOneBotEvent(message, {
			selfId: this.selfId,
			groupName: (tid) => this.groupNames.get(tid) ?? tid,
			resolvedConversationId: (tid) => (tid.includes('@chatroom')
				? conversationId(tid, this.groupNames.get(tid))
				: onebotId(tid)),
			nicknameOf: (wxid) => this.names.get(wxid) ?? '',
			mediaUrl: (assetId, kind) => this.media.urlOf(assetId, this.assets.get(assetId)?.contentType || CONTENT_TYPE[kind] || undefined)
		});
		if (event === null) {
			this.log.debug(`[event] 跳过消息 ${id}（自己发的 / 撤回 / 空内容）`);
			return;
		}
		this.quotes.set(event.message_id, { serverId: String(message.serverId ?? ''), messageId: id });
		this.trim(this.quotes, 200);
		const sent = this.onebot.broadcast(event);
		const kinds = (Array.isArray(event.message) ? event.message : []).map((s) => s?.type ?? '?').join('+');
		this.log.debug(`[event] ${group ? '群' : '私聊'} ${event.group_id ?? event.user_id} 收到一条 [${kinds}]（送达 ${sent} 个客户端）`);
	}

	/**
	 * 消息对象里默认**不带**媒体清单（实测 `media: []`），要单独问 `/messages/{id}/media`。
	 * 不问的结果：图片只剩「[图片]」、语音只剩「[语音]」，fish-soul 那边就"看不见、听不着"。
	 */
	async ensureMedia(message) {
		if (Array.isArray(message.media) && message.media.length > 0) return;
		const type = Number(message.type);
		if (![3, 34, 43, 47, 49, 62].includes(type)) return;
		try {
			let items = await this.mediaItems(message.id);
			if (items.length === 0) {
				message.media = [];
				return;
			}
			// agent-wechat 的媒体是**懒下载**的：刚收到消息时整篇资产都是 pending（在桌面端点开会话才会落盘）。
			// 所以先催一次下载、等一小会儿；仍没就绪也照常往下走 —— 图片/语音段先给出去，
			// fish-soul 真要字节时 /media 端点会再催（见 fetchAsset）。否则就会退化成纯文字，她自然"看不见"。
			if (items.every((item) => item.state !== 'available')) {
				await this.triggerDownload(message.id, items);
				items = await this.waitAvailable(message.id, items);
			}
			message.media = this.pickBest(items).map((item) => ({
				id: item.id,
				kind: item.kind,
				state: item.state,
				contentType: item.contentType,
				filename: item.filename ?? undefined,
				byteLength: item.byteLength
			}));
			if (message.media.every((item) => item.state !== 'available')) {
				this.log.warn(`[media] 消息 ${message.id} 仍没就绪（${message.media.map((i) => i.state).join('/')}），先给出媒体段，等 /media 时再催`);
			}
		} catch (error) {
			this.log.warn(`[media] 消息 ${message.id} 取媒体清单失败：${error?.message ?? error}`);
		}
	}

	/** 消息的媒体资产（失败的不要）。 */
	async mediaItems(messageId) {
		const page = await this.client.messageMedia(messageId);
		const items = Array.isArray(page?.items) ? page.items : [];
		return items.filter((item) => item?.id && item.state !== 'failed');
	}

	/** 让 agent-wechat 去把资产拉下来（桌面端不点开也能拉）。 */
	async triggerDownload(messageId, items) {
		for (const item of items) {
			try {
				await this.client.transferMedia(messageId, {
					assetId: item.id,
					quality: item.kind === 'voice' ? 'normal' : 'original'
				});
			} catch (error) {
				this.log.debug(`[media] 催下载失败（${item.id}）：${error?.message ?? error}`);
			}
		}
	}

	/** 等资产就绪；最多 4 轮（约 2 秒），不为了等图把整轮回复拖住。 */
	async waitAvailable(messageId, items) {
		let now = items;
		for (let round = 0; round < 4; round += 1) {
			await new Promise((resolve) => setTimeout(resolve, 500));
			try {
				now = await this.mediaItems(messageId);
			} catch { return now; }
			if (now.some((item) => item.state === 'available')) return now;
		}
		return now;
	}

	/** 同一类只留一条（原图 + 缩略图会变成两张图）：优先已就绪，其次字节大的。 */
	pickBest(items) {
		const best = new Map();
		const score = (item) => (item.state === 'available' ? 1e12 : 0) + (Number(item.byteLength) || 0);
		for (const item of items) {
			const key = String(item.kind ?? 'file');
			const prev = best.get(key);
			if (prev === undefined || score(item) > score(prev)) best.set(key, item);
		}
		return [...best.values()];
	}

	remember(key) {
		this.seen.set(key, Date.now());
		this.trim(this.seen, 800);
	}

	trim(map, max) {
		while (map.size > max) map.delete(map.keys().next().value);
	}

	async groupNameOf(threadId) {
		const hit = this.groupNames.get(threadId);
		if (hit !== undefined && hit !== '') return hit;
		let name = threadId;
		try {
			const info = await this.client.groupInfo(threadId);
			name = String(info?.displayName ?? info?.display ?? info?.name ?? info?.nickname ?? info?.roomName ?? '') || threadId;
		} catch (error) {
			this.log.debug(`[native] 取群名失败（${threadId}）：${error?.message ?? error}`);
		}
		this.groupNames.set(threadId, name);
		return name;
	}

	// ---- 媒体 ----

	/** 把媒体的字节取回来（fish-soul 通过 /media/<assetId> 来要）。 */
	async fetchAsset(assetId) {
		const meta = this.assets.get(assetId);
		const type = meta?.contentType || CONTENT_TYPE[meta?.kind] || undefined;
		try {
			// 已经落过盘的直接取，省两次往返。
			return { bytes: await this.client.mediaBytes(assetId), contentType: type };
		} catch (error) {
			if (meta === undefined) throw error;
			const { bytes } = await this.client.downloadMessageMedia(meta.messageId, {
				assetId,
				itemId: meta.itemId,
				quality: meta.kind === 'voice' ? 'normal' : 'original'
			});
			return { bytes, contentType: type };
		}
	}

	/** 素材还没落到本地时，先让 agent-wechat 去拉一次。 */
	async downloadAsset(meta, assetId) {
		try {
			await this.client.transferMedia(meta.messageId, {
				assetId,
				quality: meta.kind === 'voice' ? 'normal' : 'original'
			});
			return;
		} catch (error) {
			this.log.debug(`[media] transfer 失败（${assetId}）：${error?.message ?? error}`);
		}
		try {
			await this.client.messageMedia(meta.messageId, { itemId: meta.itemId });
		} catch (error) {
			this.log.debug(`[media] messageMedia 失败（${assetId}）：${error?.message ?? error}`);
		}
	}

	// ---- 动作 ----

	async onAction(action, params) {
		switch (action) {
			case 'get_login_info':
			case 'get_self_info':
				return { user_id: this.selfId, nickname: this.nickname };
			case 'get_status':
				return { online: this.ready, good: true };
			case 'get_version_info':
				return {
					app_name: 'wechat-adapter',
					app_version: VERSION,
					protocol_version: 'v11',
					// 语音走 record 段：fish-soul 自己合成，这边只负责发出去。
					voice_record: true
				};
			case 'get_group_list':
				return this.book.listGroups().map((g) => ({ group_id: g.id, group_name: g.name, member_count: 0 }));
			case 'get_friend_list':
				return this.book.listPrivates().map((p) => ({ user_id: p.id, nickname: p.name, remark: '' }));
			case 'get_sticker_list':
				return await this.stickerList(params);
			case 'get_voice_capability':
				return { voice: true, mode: 'record' };
			case 'send_voice_text':
				// agent-wechat 不做 TTS，本适配器也不做：让 fish-soul 合成后发 record 段。
				return { status: 'rejected', error: '语音请用 record 段发送（本适配器不合成语音）' };
			case 'send_private_msg':
			case 'send_group_msg':
			case 'send_msg':
				return await this.sendMessage(action, params);
			default:
				throw Object.assign(new Error(`不支持的动作：${action}`), { retcode: 1404 });
		}
	}

	async stickerList(params) {
		const group = params?.kind === 'group';
		const target = Number(params?.target ?? params?.group_id ?? params?.user_id ?? 0);
		const hit = this.book.lookup(target, group);
		if (hit === null) return { enabled: false, stickers: [], error: '这个会话还没聊过，等它发一条消息再试' };
		let list = [];
		try {
			const r = await this.client.stickers();
			list = Array.isArray(r?.items) ? r.items : [];
		} catch (error) {
			return { enabled: false, stickers: [], error: String(error?.message ?? error) };
		}
		const query = String(params?.query ?? '').trim().toLowerCase();
		return {
			enabled: true,
			// fish-soul 里的表情 id 是 64 位十六进制；原生是 32 位，补一段哈希凑够（发送时再截回 32 位）。
			stickers: list
				.map((s) => {
					const id = stickerKeyOf(String(s?.id ?? s?.stickerId ?? ''));
					// agent-wechat 的 caption 全是 null：给个稳定短名（id 前 6 位），
					// 不然 fish-soul 那边按名字一个都搜不到，等于表情发不出去。
					const name = String(s?.description ?? s?.caption ?? s?.name ?? '') || (id === '' ? '' : `表情${id.slice(0, 6)}`);
					return {
						id,
						description: name,
						tags: Array.isArray(s?.tags) && s.tags.length > 0 ? s.tags.map(String) : (name === '' ? [] : [name])
					};
				})
				.filter((s) => s.id !== '')
				.filter((s) => query === '' || s.description.toLowerCase().includes(query) || s.tags.some((t) => t.toLowerCase().includes(query)))
		};
	}

	async sendMessage(action, params) {
		const group = action === 'send_group_msg' || (action === 'send_msg' && params?.message_type === 'group');
		const target = Number(group ? params?.group_id : params?.user_id);
		const hit = this.book.lookup(target, group);
		if (hit === null) {
			throw new Error(`不认识的${group ? '群' : '好友'} id：${target}（还没收到过它的消息，先让它说一句）`);
		}
		const segments = params?.message ?? params?.messages ?? [];
		const { steps, unsupported } = toNativeSteps(segments);
		if (unsupported.length > 0) this.log.warn(`[send] 这些消息段发不了，已跳过：${unsupported.join(', ')}`);
		if (steps.length === 0) throw new Error('这条消息没有可发送的内容');
		const quote = this.quoteOf(steps);
		// 同一个会话串行发，避免图片和文字乱序。
		const prev = this.sends.get(hit.threadId) ?? Promise.resolve();
		const task = prev.catch(() => {}).then(() => this.runSteps(hit, steps, quote));
		this.sends.set(hit.threadId, task);
		task.finally(() => {
			if (this.sends.get(hit.threadId) === task) this.sends.delete(hit.threadId);
		}).catch(() => {});
		await task;
		return { message_id: Date.now(), message_seq: this.onebot.nextSeq() };
	}

	quoteOf(steps) {
		const first = steps.find((s) => s.kind === 'text');
		const id = first?.quoteId;
		if (!id) return null;
		const ref = this.quotes.get(String(id));
		// 原生要求 {messageId, serverId} 两个都在，少一个就不带引用（别让整条消息发不出去）。
		return ref !== undefined && ref.serverId !== '' ? { messageId: ref.messageId, serverId: ref.serverId } : null;
	}

	async runSteps(hit, steps, quote) {
		let quoteLeft = quote;
		for (const step of steps) {
			if (step.kind === 'text') {
				await this.client.sendText(hit.threadId, step.text, quoteLeft === null ? {} : { quote: quoteLeft });
				// 引用只能挂在第一条上，之后的文本就是普通消息。
				quoteLeft = null;
			} else if (step.kind === 'sticker') {
				const id = String(step.stickerId ?? '');
				if (!/^[a-f0-9]{32,64}$/i.test(id)) throw new Error(`表情 id 不合法：${id}`);
				await this.client.sendSticker(hit.threadId, id.slice(0, 32).toLowerCase());
				quoteLeft = null;
			} else {
				// agent-wechat 的发送只认 image / voice / video，文件没有对应通道。
				if (step.kind !== 'image' && step.kind !== 'voice') {
					throw new Error(`这个后端发不了 ${step.kind}（只支持文字、图片、收藏表情、语音）`);
				}
				const file = await this.readRef(step.ref, step.kind);
				const uploaded = await this.client.upload(file.bytes, { filename: file.filename, contentType: file.contentType });
				const sourceId = String(uploaded?.id ?? uploaded?.assetId ?? uploaded?.sourceId ?? '');
				if (sourceId === '') throw new Error(`上传${step.kind}失败（没拿到 assetId）`);
				await this.client.sendMedia(hit.threadId, { kind: step.kind, sourceId });
				quoteLeft = null;
			}
		}
	}

	/** OneBot 的 file 字段 → 字节。支持 base64://、data:、http(s)、本地路径。 */
	async readRef(ref, kind) {
		const text = String(ref ?? '');
		const limit = LIMIT[kind] ?? LIMIT.file;
		const asFile = (bytes, contentType, ext) => {
			if (bytes.length === 0) throw new Error(`要发的${kind}是空的`);
			if (bytes.length > limit) throw new Error(`要发的${kind}太大（${bytes.length} 字节 > ${limit}）`);
			return { bytes, contentType, filename: `out-${Date.now()}${ext}` };
		};
		switch (mediaRefKind(text)) {
			case 'base64': {
				const bytes = Buffer.from(text.replace(/^base64:\/\//i, ''), 'base64');
				return asFile(bytes, CONTENT_TYPE[kind] ?? 'application/octet-stream', kind === 'voice' ? '.silk' : kind === 'image' ? '.jpg' : '.bin');
			}
			case 'data': {
				const m = /^data:([^;,]*)(;base64)?,(.*)$/is.exec(text);
				if (m === null) throw new Error('data: 地址不合法');
				const bytes = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
				return asFile(bytes, m[1] || CONTENT_TYPE[kind] || 'application/octet-stream', extFromType(m[1]));
			}
			case 'url': {
				const res = await fetch(text, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
				if (!res.ok) throw new Error(`下载${kind}失败：HTTP ${res.status}`);
				const bytes = Buffer.from(await res.arrayBuffer());
				const type = String(res.headers.get('content-type') ?? '').split(';')[0].trim() || CONTENT_TYPE[kind];
				return asFile(bytes, type, extFromType(type));
			}
			case 'path': {
				const file = isAbsolute(text) ? text : join(HOME, text);
				const bytes = await readFile(file);
				const type = EXT_TYPE[extname(file).toLowerCase()] ?? CONTENT_TYPE[kind] ?? 'application/octet-stream';
				return asFile(bytes, type, extname(file).toLowerCase());
			}
			default:
				throw new Error('要发的文件是空的（file 字段没给）');
		}
	}

	async stop() {
		this.stopping = true;
		try { this.abort?.abort(); } catch { /* 忽略 */ }
		await Promise.allSettled([this.onebot?.close(), this.media?.close()]);
		this.book.save();
	}
}

/** 原生 32 位表情 id → fish-soul 认的 64 位（多出来的一段是哈希，发送时截回 32 位）。 */
function stickerKeyOf(id) {
	if (id === '') return '';
	if (/^[a-f0-9]{64}$/i.test(id)) return id.toLowerCase();
	if (!/^[a-f0-9]{16,64}$/i.test(id)) return '';
	const normalized = id.toLowerCase();
	return normalized.length === 32
		? normalized + normalizeHashTail(normalized)
		: normalized.padEnd(64, '0').slice(0, 64);
}

function normalizeHashTail(id32) {
	// 稳定即可：同一个 id 每次都要算出同一串尾巴。
	let h = 0x811c9dc5;
	for (const ch of `sticker:${id32}`) {
		h ^= ch.codePointAt(0);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, '0').repeat(4);
}

const extFromType = (type) => {
	const key = `x${String(type ?? '').toLowerCase()}`;
	for (const [ext, t] of Object.entries(EXT_TYPE)) if (`x${t}` === key) return ext;
	if (key === 'ximage/jpeg') return '.jpg';
	return '';
};

async function main() {
	const { cfg, file } = loadConfig(process.argv.slice(2));
	const log = makeLogger(cfg.log.level, cfg.log.file ? atHome(cfg.log.file) : '');
	const bridge = new Bridge(cfg, log);
	log.info(`[adapter] 启动（配置 ${file}）`);
	await bridge.start();
	const bye = async () => {
		log.info('[adapter] 退出中…');
		await bridge.stop();
		process.exit(0);
	};
	process.on('SIGINT', () => void bye());
	process.on('SIGTERM', () => void bye());
	process.on('unhandledRejection', (error) => log.error(`[adapter] 未处理的 Promise 异常：${error?.stack ?? error}`));
	// 常驻：事件循环和 ws 服务会把进程挂住。
	process.stdin?.resume?.();
}

main().catch((error) => {
	console.error(`${new Date().toISOString()} [error] 启动失败：${error?.stack ?? error}`);
	process.exit(1);
});

export { Bridge, loadConfig, stickerKeyOf };
