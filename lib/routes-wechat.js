/**
 * routes-wechat.js —— 「平台 → 微信」设置页的接口（前缀与其它接口一致：/api/plugins/fish-soul/wechat/*）。
 *
 * 为什么单独一个文件：routes.js 已经有 1400+ 行，而且我们要长期跟上游 dsh-fish-soul 合并 ——
 * 把微信这块单独放，routes.js 里只在分发处加一行调用，上游改了那边也不容易冲突。
 *
 * 🔴 不要从这个文件 import routes.js（哪怕只是拿 readBody）：routes.js 会 import 本文件，
 *    两头互相 import 就成环，运行时报 TDZ（`test/check-import-cycles.mjs` 会抓）。
 *    readBody / sameOrigin 这类工具由调用方通过参数传进来。
 */
import { maskKey } from './mask.js';
import { clampReplyWindow } from './gateway-util.js';

const list = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const bool = (v, d) => (typeof v === 'boolean' ? v : d);

/** 面板要看的微信状态：配置（密钥打码）+ 连接状态 + 白名单候选项。 */
export function wechatState(deps) {
	const w = deps.getConfig().wechat ?? {};
	const st = deps.wechat?.status?.() ?? {};
	const interject = w.interject ?? {};
	const voice = w.voice ?? {};
	const targets = deps.wechat?.targetsCache ?? { groups: [], privates: [] };
	return {
		ok: true,
		config: {
			enabled: w.enabled === true,
			wsUrl: w.wsUrl ?? 'ws://127.0.0.1:11229/ws',
			accessTokenMasked: maskKey(w.accessToken ?? ''),
			hasAccessToken: String(w.accessToken ?? '') !== '',
			masterUid: String(w.masterUid ?? ''),
			groupAllowList: list(w.groupAllowList),
			allGroups: w.allGroups === true,
			privateAllowList: list(w.privateAllowList),
			allFriends: w.allFriends === true,
			mentionOnly: w.mentionOnly !== false,
			replyWindowMinutes: clampReplyWindow(w.replyWindowMinutes),
			followUpCount: num(w.followUpCount, 3),
			followUpSeconds: num(w.followUpSeconds, 120),
			followUpSmart: w.followUpSmart === true,
			batchMs: num(w.batchMs, 3000),
			batchMaxWaitMs: num(w.batchMaxWaitMs, 8000),
			callNames: list(w.callNames),
			readerBaseUrl: String(w.readerBaseUrl ?? ''),
			readerConfigured: String(w.readerConfigPath ?? '') !== '' || String(w.readerToken ?? '') !== '',
			readImages: w.readImages !== false,
			stickerSend: w.stickerSend !== false,
			voice: {
				enabled: voice.enabled === true,
				mode: ['text', 'voice', 'both'].includes(voice.mode) ? voice.mode : 'text',
				minChars: num(voice.minChars, 4),
				maxChars: num(voice.maxChars, 80)
			},
			interject: {
				enabled: interject.enabled === true,
				chance: num(interject.chance, 0.05),
				cooldownMinutes: num(interject.cooldownMinutes, 15),
				maxPerHour: num(interject.maxPerHour, 3)
			}
		},
		channel: {
			connected: st.connected === true,
			selfId: String(st.selfId ?? ''),
			nickname: String(st.nickname ?? ''),
			lastError: String(st.lastError ?? ''),
			connectedAt: st.connectedAt ?? null,
			pending: num(st.pending, 0)
		},
		targets
	};
}

/** 把面板提交的字段并进 `wechat` 段；只认契约里列出的键（多传的一律忽略）。 */
function applyPatch(w, body) {
	const patch = {};
	const take = (key, read) => { if (body[key] !== undefined) patch[key] = read(body[key]); };
	take('enabled', (v) => bool(v, w.enabled === true));
	take('wsUrl', (v) => String(v ?? '').trim());
	if (body.accessToken !== undefined && String(body.accessToken).trim() !== '') patch.accessToken = String(body.accessToken).trim();
	take('masterUid', (v) => String(v ?? '').trim());
	take('groupAllowList', (v) => list(v));
	take('allGroups', (v) => v === true);
	take('privateAllowList', (v) => list(v));
	take('allFriends', (v) => v === true);
	take('mentionOnly', (v) => v !== false);
	take('replyWindowMinutes', (v) => clampReplyWindow(v));
	take('followUpCount', (v) => Math.min(8, Math.max(0, Math.floor(num(v, 3)))));
	take('followUpSeconds', (v) => Math.min(1800, Math.max(0, Math.floor(num(v, 120)))));
	take('followUpSmart', (v) => v === true);
	take('batchMs', (v) => Math.min(20_000, Math.max(0, Math.floor(num(v, 3000)))));
	take('batchMaxWaitMs', (v) => Math.min(60_000, Math.max(0, Math.floor(num(v, 8000)))));
	take('callNames', (v) => list(v));
	take('readerBaseUrl', (v) => String(v ?? '').trim());
	if (body.readerToken !== undefined && String(body.readerToken).trim() !== '') patch.readerToken = String(body.readerToken).trim();
	take('readerConfigPath', (v) => String(v ?? '').trim());
	take('readImages', (v) => v !== false);
	take('stickerSend', (v) => v !== false);
	if (body.voice && typeof body.voice === 'object') {
		const cur = w.voice ?? {};
		const v = body.voice;
		patch.voice = {
			...cur,
			...(v.enabled !== undefined ? { enabled: v.enabled === true } : {}),
			...(v.mode !== undefined ? { mode: ['text', 'voice', 'both'].includes(v.mode) ? v.mode : (cur.mode ?? 'text') } : {}),
			...(v.minChars !== undefined ? { minChars: Math.min(500, Math.max(0, Math.floor(num(v.minChars, 4)))) } : {}),
			...(v.maxChars !== undefined ? { maxChars: Math.min(2000, Math.max(1, Math.floor(num(v.maxChars, 80)))) } : {})
		};
	}
	if (body.interject && typeof body.interject === 'object') {
		const cur = w.interject ?? {};
		const v = body.interject;
		patch.interject = {
			...cur,
			...(v.enabled !== undefined ? { enabled: v.enabled === true } : {}),
			...(v.chance !== undefined ? { chance: Math.min(1, Math.max(0, num(v.chance, 0.05))) } : {}),
			...(v.cooldownMinutes !== undefined ? { cooldownMinutes: Math.min(1440, Math.max(0, num(v.cooldownMinutes, 15))) } : {}),
			...(v.maxPerHour !== undefined ? { maxPerHour: Math.min(30, Math.max(0, Math.floor(num(v.maxPerHour, 3)))) } : {})
		};
	}
	return patch;
}

/**
 * 分发微信那几条接口。
 * @returns {Promise<boolean>} true = 已经处理并回过响应
 */
export async function handleWechatRoute({ method, path, url, req, res, send, deps, readBody, sameOrigin }) {
	if (!path.startsWith('/wechat/')) return false;
	const w = deps.getConfig().wechat ?? {};

	if (method === 'GET' && path === '/wechat/state') {
		// 第一次打开页面时白名单候选项还没拉过：这里不阻塞（拉微信会话可能要几秒），
		// 后台起一次，面板 5 秒轮询下一轮就能拿到。
		if (deps.wechat && deps.wechat.targetsCache === null) deps.wechat.targets({}).catch(() => null);
		send(200, wechatState(deps));
		return true;
	}

	if (method === 'GET' && path === '/wechat/targets') {
		if (!deps.wechat) { send(200, { ok: false, error: '微信通道没装配' }); return true; }
		const refresh = url.searchParams.get('refresh') === '1';
		const targets = await deps.wechat.targets({ refresh }).catch(() => ({ groups: [], privates: [] }));
		send(200, { ok: true, targets });
		return true;
	}

	if (method === 'POST' && path === '/wechat/config') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		let body = {};
		try { body = JSON.parse(await readBody(req, deps.log) || '{}'); } catch { send(400, { ok: false, error: 'body 不是 JSON' }); return true; }
		const patch = applyPatch(w, body ?? {});
		const next = { ...w, ...patch };
		deps.saveConfig({ wechat: next });
		// 连接参数**真变了**才重连（只按键存在就重连的话，改一次白名单也会把微信桥断一次）
		const reconnect = (patch.enabled !== undefined && patch.enabled !== (w.enabled === true))
			|| (patch.wsUrl !== undefined && patch.wsUrl !== String(w.wsUrl ?? ''))
			|| (patch.accessToken !== undefined && patch.accessToken !== String(w.accessToken ?? ''));
		if (reconnect && deps.wechat) {
			try { deps.wechat.restart(); } catch { /* 重启失败下一次 onclose 会自己重连 */ }
		}
		send(200, wechatState(deps));
		return true;
	}

	if (method === 'POST' && path === '/wechat/restart') {
		if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return true; }
		if (deps.wechat) {
			try { deps.wechat.restart(); } catch (error) {
				send(200, { ok: false, error: String(error instanceof Error ? error.message : error) });
				return true;
			}
		}
		send(200, wechatState(deps));
		return true;
	}

	return false;
}
