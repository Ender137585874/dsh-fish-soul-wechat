/**
 * wechat.js —— 微信渠道：接到 微信桥 的 OneBot 11 反向 WS 服务端上（默认 ws://127.0.0.1:11229/ws）。
 *
 * 和 QQ 渠道（snowluma.js）**方向相反**：
 *  - 那边连的是 SnowLuma 提供的正向 WS，我们发动作、收事件；
 *  - 这边连的是 微信桥 自己开的**服务端**（微信 hook 连的就是它）。我们作为第二个客户端接上去，
 *    收到的是它广播出来的原始 OneBot 事件；发消息则是把自己的动作帧发过去，
 *    由它转发给微信 hook 并把回执送回来（见 微信桥 的 reverse-ws-server.js）。
 *
 * 所以这个类只做三件事：连上去 / 把事件交出去 / 把文字消息发出去。
 * 认人、白名单、开不开会话全在 gateway.js。
 */

import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const RECONNECT_STEPS_MS = [1000, 2000, 5000, 10_000, 30_000];
const CALL_TIMEOUT_MS = 30_000;
/** 取图给足时间：reader 那边解一张图最长要十几秒（它自己的子进程有 11 秒上限）。 */
const IMAGE_TIMEOUT_MS = 30_000;

/** 连接关掉的原因，写成人能看懂的一句话。 */
export function closeReason(ev) {
	const code = Number(ev?.code);
	const reason = String(ev?.reason ?? '').trim();
	if (code === 1008 || code === 4001 || code === 403) return `微信这边拒了连接（检查 OneBot 令牌${reason ? `：${reason}` : ''}）`;
	if (code === 1006) return '连不上 微信桥（后台没跑 / 端口不对）';
	if (code === 1000) return '和 微信桥 的连接被正常关闭';
	if (code === 1001 || code === 1012 || code === 1013) return `和 微信桥 的连接断开（服务端重启或过载，code ${code}），正在重连`;
	if (Number.isFinite(code) && code !== 1005) return `和 微信桥 的连接断开（code ${code}${reason ? `：${reason}` : ''}），正在重连`;
	return '连不上 微信桥（后台没跑 / 地址不对）';
}

/** 消息段里的纯文字（微信这边只发文字：hook 的发送动作只认文本段）。 */
export function textOfSegments(segments) {
	const list = Array.isArray(segments) ? segments : [];
	return list
		.filter((s) => s?.type === 'text' && typeof s?.data?.text === 'string')
		.map((s) => String(s.data.text))
		.join('')
		.trim();
}

export class WeChatChannel {
	/**
	 * @param {object} deps
	 * @param {() => {enabled?: boolean, wsUrl?: string, accessToken?: string}} deps.getConfig
	 * @param {(level: string, msg: string) => void} [deps.log]
	 * @param {(event: object) => void} [deps.onEvent]
	 * @param {() => void} [deps.onConnected]
	 * @param {typeof WebSocket} [deps.WebSocketImpl] 测试注入
	 */
	constructor({ getConfig, log, onEvent, onConnected, WebSocketImpl }) {
		this.getConfig = getConfig;
		this.log = log ?? (() => {});
		this.onEvent = onEvent ?? (() => {});
		this.onConnected = onConnected ?? (() => {});
		this.WebSocketImpl = WebSocketImpl ?? globalThis.WebSocket;
		this.ws = null;
		this.connected = false;
		this.selfId = '';
		this.nickname = '';
		this.lastError = null;
		this.connectedAt = null;
		this.stopped = true;
		this.attempt = 0;
		this.reconnectTimer = null;
		this.seq = 0;
		/** 设置页白名单用的会话列表缓存（见 targets()） */
		this.targetsCache = null;
		this.targetsAt = 0;
		/** 每个会话「能不能发语音」的缓存（60 秒，见 voiceCapability()） */
		this.voiceCaps = new Map();
		/** @type {Map<string, {resolve: Function, reject: Function, timer: any}>} */
		this.pending = new Map();
	}

	status() {
		return {
			connected: this.connected,
			selfId: this.selfId,
			lastError: this.lastError,
			connectedAt: this.connectedAt,
			pending: this.pending.size
		};
	}

	start() {
		this.stopped = false;
		this.connect();
	}

	stop() {
		this.stopped = true;
		if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
		this.closeSocket();
	}

	restart() {
		this.stop();
		if (this.getConfig().enabled === true) this.start();
	}

	closeSocket() {
		const ws = this.ws;
		this.ws = null;
		this.connected = false;
		for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('连接已断开')); }
		this.pending.clear();
		if (ws !== null) { try { ws.close(); } catch { /* 已关闭 */ } }
	}

	buildUrl() {
		const cfg = this.getConfig();
		const url = new URL(String(cfg.wsUrl || 'ws://127.0.0.1:11229/ws'));
		const tok = String(cfg.accessToken ?? '');
		if (tok !== '') url.searchParams.set('access_token', tok);
		return url.toString();
	}

	connect() {
		if (this.stopped) return;
		if (typeof this.WebSocketImpl !== 'function') {
			this.lastError = '当前 Node 没有内置 WebSocket（需要 Node 22 及以上）';
			this.log('error', `[fish-soul] 微信：${this.lastError}`);
			return;
		}
		let ws;
		try {
			ws = new this.WebSocketImpl(this.buildUrl());
		} catch (error) {
			this.lastError = `地址无效：${String(error instanceof Error ? error.message : error)}`;
			this.log('error', `[fish-soul] 微信：${this.lastError}`);
			return;
		}
		this.ws = ws;
		ws.onopen = () => {
			if (this.ws !== ws) return;
			this.connected = true;
			this.attempt = 0;
			this.lastError = null;
			this.connectedAt = Date.now();
			this.log('info', '[fish-soul] 微信：已连上 微信桥 的 OneBot 服务端');
			try { void this.onConnected(); } catch (error) {
				this.log('warn', `[fish-soul] 微信：连上后的回调失败：${String(error instanceof Error ? error.message : error)}`);
			}
		};
		ws.onmessage = (ev) => {
			if (this.ws !== ws) return;
			this.handleFrame(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
		};
		ws.onerror = (ev) => {
			if (this.ws !== ws) return;
			this.lastError = String(ev?.message ?? ev?.error?.message ?? '连接出错（微信桥 没开或端口不对）');
		};
		ws.onclose = (ev) => {
			if (this.ws !== ws) return;
			const wasConnected = this.connected;
			this.closeSocket();
			this.lastError = closeReason(ev);
			if (wasConnected) this.log('warn', `[fish-soul] 微信：和 微信桥 的连接断开（${ev?.code ?? '?'}），稍后重连`);
			else if (this.attempt === 0) this.log('warn', `[fish-soul] 微信：${this.lastError}`);
			this.scheduleReconnect();
		};
	}

	scheduleReconnect() {
		if (this.stopped || this.reconnectTimer !== null) return;
		const delay = RECONNECT_STEPS_MS[Math.min(this.attempt, RECONNECT_STEPS_MS.length - 1)];
		this.attempt++;
		this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
		this.reconnectTimer.unref?.();
	}

	handleFrame(text) {
		let msg;
		try { msg = JSON.parse(text); } catch { return; }
		if (msg === null || typeof msg !== 'object') return;
		if (msg.echo !== undefined && this.pending.has(String(msg.echo))) {
			const key = String(msg.echo);
			const p = this.pending.get(key);
			this.pending.delete(key);
			clearTimeout(p.timer);
			if (msg.status === 'ok' || msg.retcode === 0) p.resolve(msg.data ?? null);
			else p.reject(new Error(`${msg.wording || msg.message || msg.msg || 'OneBot 调用失败'}（retcode ${msg.retcode ?? '?'}）`));
			return;
		}
		if (msg.post_type === undefined) return;
		if (msg.post_type === 'meta_event') {
			if (msg.self_id !== undefined && this.selfId === '') this.selfId = String(msg.self_id);
			return;
		}
		try { this.onEvent(msg); } catch (error) {
			this.log('error', `[fish-soul] 微信：处理事件出错：${String(error instanceof Error ? error.message : error)}`);
		}
	}

	/** 调一个 OneBot 接口（由 微信桥 转发给微信 hook）；未连接直接拒绝。 */
	call(action, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
		const ws = this.ws;
		if (ws === null || !this.connected) return Promise.reject(new Error('微信未连接'));
		const echo = `fw-${Date.now().toString(36)}-${++this.seq}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(echo);
				reject(new Error(`${action} 超时`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(echo, { resolve, reject, timer });
			try {
				ws.send(JSON.stringify({ action, params, echo }));
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(echo);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	/**
	 * reader API 的地址和令牌。
	 *
	 * 优先读 微信桥 自己的 `state/wechat-io-config.json`（reader_token 是它生成的，
	 * 换了机器 / 重装就变），读不到再退回设置页里的那份。
	 */
	readerConfig() {
		const cfg = this.getConfig();
		let base = String(cfg.readerBaseUrl ?? '').trim();
		let token = String(cfg.readerToken ?? '').trim();
		const file = String(cfg.readerConfigPath ?? '').trim();
		if (file !== '') {
			try {
				const j = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
				const b = String(j?.reader_base_url ?? '').trim();
				const t = String(j?.reader_token ?? '').trim();
				if (b !== '') base = b;
				if (t !== '') token = t;
			} catch { /* 文件不在 / 读不动：用设置页里的 */ }
		}
		return { base: base.replace(/\/+$/, ''), token };
	}

	/**
	 * 取一张入站图片的字节。
	 *
	 * 微信 hook 的消息段里只有内部编号（`wxmedia://image/<64hex>`），图本身要问
	 * 微信桥 的 reader API：`GET /api/v1/images/<id>` 回 JSON，图在 `b64` 里。
	 * 失败返回 null（上层按「这轮她没看见图」处理，日志里会留一行原因）。
	 */
	async fetchImage(id) {
		const key = String(id ?? '').trim();
		if (!/^[a-f0-9]{64}$/.test(key)) return null;
		const { base, token } = this.readerConfig();
		if (base === '' || token === '') {
			this.log('warn', '[fish-soul] 微信取图缺 reader 地址 / 令牌（微信桥 的 state/wechat-io-config.json 或设置里微信段）');
			return null;
		}
		let res;
		try {
			res = await fetch(`${base}/api/v1/images/${key}`, {
				headers: { Authorization: `Bearer ${token}` },
				redirect: 'error',
				signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS)
			});
		} catch (error) {
			this.log('warn', `[fish-soul] 微信取图请求失败：${String(error instanceof Error ? error.message : error)}`);
			return null;
		}
		const body = await res.json().catch(() => null);
		if (!res.ok || typeof body?.b64 !== 'string' || body.b64 === '') {
			const why = body?.error ? ` ${String(body.error).slice(0, 80)}` : '';
			this.log('warn', `[fish-soul] 微信取图失败：HTTP ${res.status}${why}`);
			return null;
		}
		const bytes = Buffer.from(body.b64, 'base64');
		return bytes.length > 0 ? bytes : null;
	}

	/**
	 * 设置页用：这个微信账号下能聊的私聊 / 群（id 用 OneBot 那套数字 id，和白名单同一种写法）。
	 *
	 * 先问 OneBot 后端要（`get_group_list` / `get_friend_list`，任何 OneBot 实现都有）；
	 * 后端不支持就问 微信桥 reader 的会话列表。60 秒内复用，`refresh` 强制重拉。
	 */
	async targets({ refresh = false } = {}) {
		const now = Date.now();
		if (refresh !== true && this.targetsCache !== null && now - this.targetsAt < 60_000) return this.targetsCache;
		const out = (await this.targetsFromActions()) ?? (await this.targetsFromReader());
		this.targetsCache = out;
		this.targetsAt = now;
		return out;
	}

	/** 问 OneBot 后端要名单；后端没这两个动作（或还空着）就回 null，交给 reader。 */
	async targetsFromActions() {
		if (this.ws === null || !this.connected) return null;
		let groups;
		let friends;
		try {
			groups = await this.call('get_group_list', {}, 10_000);
			friends = await this.call('get_friend_list', {}, 10_000);
		} catch {
			return null;
		}
		if (!Array.isArray(groups) || !Array.isArray(friends)) return null;
		if (groups.length === 0 && friends.length === 0) return null;
		const idOf = (v) => String(v ?? '').trim();
		const good = (v) => /^[1-9]\d{0,15}$/.test(v);
		return {
			groups: groups
				.map((g) => ({ id: idOf(g?.group_id), name: String(g?.group_name ?? '').trim() || idOf(g?.group_id) }))
				.filter((g) => good(g.id)),
			privates: friends
				.map((f) => ({ id: idOf(f?.user_id), name: String(f?.remark ?? '').trim() || String(f?.nickname ?? '').trim() || idOf(f?.user_id) }))
				.filter((p) => good(p.id))
		};
	}

	/** 老路径：微信桥 reader 的会话列表（agent-wechat 起来之后可以不用它）。 */
	async targetsFromReader() {
		const { base, token } = this.readerConfig();
		if (base === '' || token === '') return { groups: [], privates: [] };
		let body = null;
		try {
			const res = await fetch(`${base}/api/v1/sessions?limit=500`, {
				headers: { Authorization: `Bearer ${token}` },
				redirect: 'error',
				signal: AbortSignal.timeout(10_000)
			});
			body = await res.json().catch(() => null);
		} catch (error) {
			this.log('warn', `[fish-soul] 微信取会话列表失败：${String(error instanceof Error ? error.message : error)}`);
			return { groups: [], privates: [] };
		}
		const groups = [];
		const privates = [];
		for (const s of Array.isArray(body?.sessions) ? body.sessions : []) {
			const id = String(s?.conversationId ?? '').trim();
			const name = String(s?.displayName ?? s?.username ?? '').trim();
			if (!/^[1-9]\d{0,15}$/.test(id)) continue;
			(String(s?.username ?? '').includes('@chatroom') ? groups : privates).push({ id, name: name === '' ? id : name });
		}
		return { groups, privates };
	}

	/** 这条私聊/群是不是微信侧白名单里的（微信桥 自己也会挡一道，这里只管我们自己的名单）。 */
	isFriend() {
		return true;
	}

	/**
	 * 微信这边能发：文字 / 图片 / 语音 / 收藏表情。
	 *
	 * `private:<id>` / `group:<id>`（不带前缀的老调用按私聊处理）。
	 * 只有文字段时走 sendText（老路径，行为不变）；带媒体段就整条交给 OneBot 后端
	 * ——能不能发得出去由后端决定（微信桥 只认文字 + 收藏表情，
	 * agent-wechat 那边文字 / 图片 / 语音 / 表情都行）。
	 */
	async send(channelId, segments) {
		const [kind, target] = splitTarget(channelId);
		if (target === '') throw new Error(`目标无效：${channelId}`);
		const list = Array.isArray(segments) ? segments : [];
		const hasMedia = list.some((s) => s !== null && typeof s === 'object' && s.type !== undefined && s.type !== 'text');
		const text = textOfSegments(list);
		if (!hasMedia) {
			if (text === '') throw new Error('这条没有可发送的内容');
			await this.sendText(kind, target, text);
			return '';
		}
		const action = kind === 'group' ? 'send_group_msg' : 'send_private_msg';
		const params = kind === 'group' ? { group_id: Number(target), message: list } : { user_id: Number(target), message: list };
		const data = await this.call(action, params, 90_000);
		return String(data?.message_id ?? '');
	}

	/** 直接发一段文字。 */
	async sendText(kind, target, text) {
		const action = kind === 'group' ? 'send_group_msg' : 'send_private_msg';
		const params = kind === 'group'
			? { group_id: Number(target), message: [{ type: 'text', data: { text } }] }
			: { user_id: Number(target), message: [{ type: 'text', data: { text } }] };
		await this.call(action, params);
	}

	/**
	 * 这个会话里能发的收藏表情（按名字搜；微信桥 自己那边关了表情发送就回 enabled:false）。
	 * @returns {Promise<{enabled?: boolean, stickers?: Array<{id: string, description?: string, tags?: string[]}>}>}
	 */
	async stickerList(kind, target, query = '') {
		const params = { kind, target: String(target) };
		const q = String(query ?? '').trim();
		if (q !== '') params.query = q.slice(0, 100);
		return await this.call('get_sticker_list', params, 15_000) ?? {};
	}

	/** 发一张收藏表情（只认表情 id：微信 hook 发不了任意图片，这是它唯一的图片出口）。 */
	async sendSticker(kind, target, id) {
		const key = String(id ?? '');
		if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('表情 id 不合法');
		const action = kind === 'group' ? 'send_group_msg' : 'send_private_msg';
		const message = [{ type: 'wechat_sticker', data: { id: key } }];
		await this.call(action, kind === 'group'
			? { group_id: Number(target), message }
			: { user_id: Number(target), message });
	}

	/**
	 * 这个会话现在能不能发语音（bridge 的语音插件是否就绪 / 能不能授权到这个人）。
	 * 结果缓存 60 秒：每个会话的答案不会秒变，没必要每条回复都问一次。
	 * @returns {Promise<{voice: boolean, reason?: string}>}
	 */
	async voiceCapability(kind, target) {
		const key = `${kind}:${target}`;
		const hit = this.voiceCaps.get(key);
		const now = Date.now();
		if (hit !== undefined && now - hit.at < 60_000) return hit.value;
		let value = { voice: false, reason: 'unavailable' };
		try {
			const r = await this.call('get_voice_capability', { kind, target: String(target) }, 15_000);
			if (r !== null && typeof r === 'object') {
				value = {
					voice: r.voice === true,
					// `mode: 'record'` = 后端不合成语音，要我们自己合成后用 record 段发（agent-wechat 就是这样）
					...(r.mode ? { mode: String(r.mode) } : {}),
					...(r.reason ? { reason: String(r.reason) } : {})
				};
			}
		} catch (error) {
			value = { voice: false, reason: String(error instanceof Error ? error.message : error) };
		}
		this.voiceCaps.set(key, { at: now, value });
		return value;
	}

	/**
	 * 让 bridge 把这段文字合成语音发出去（合成与音色都在 微信桥 的语音插件里，
	 * 这里只负责按它的契约带一个 64 位十六进制的投递 id，用于它那边的回执核对）。
	 */
	async sendVoiceText(kind, target, text) {
		const said = String(text ?? '').trim();
		if (said === '') throw new Error('语音内容是空的');
		const deliveryId = randomBytes(32).toString('hex');
		const params = { kind, target: String(target), text: said, delivery_id: deliveryId };
		let data = await this.call('send_voice_text', params, 90_000);
		// bridge 第一次基本都回 `pending`（合成 + 原生发送还没走完，最多约 8 秒）。
		// 同一个 delivery id + 同一段文本再问一次，是「查这笔投递」而不是重发，所以可以放心重试。
		for (let i = 0; i < 2 && data?.status === 'pending'; i++) {
			await new Promise((r) => setTimeout(r, 4000));
			data = await this.call('send_voice_text', params, 90_000);
		}
		// rejected / fallback:true = 根本没提交成功，交给上层改发文字；
		// pending / unconfirmed 不能重发文字（可能其实已经发出去了，再发就成了两条）。
		if (data?.status === 'rejected' || data?.fallback === true) {
			throw new Error(String(data?.error ?? '语音被拒'));
		}
		return data;
	}
}

/** `wechat:<id>` / `wechat-group:<id>` → ['private'|'group', id]；也接受裸 id。 */
function splitTarget(channelId) {
	const s = String(channelId ?? '');
	if (s.startsWith('wechat-group:')) return ['group', s.slice('wechat-group:'.length)];
	if (s.startsWith('wechat:')) return ['private', s.slice('wechat:'.length)];
	if (s.startsWith('group:')) return ['group', s.slice('group:'.length)];
	if (s.startsWith('private:')) return ['private', s.slice('private:'.length)];
	return ['private', s];
}
