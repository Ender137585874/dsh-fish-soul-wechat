/**
 * mapper.mjs —— agent-wechat 的消息对象 ↔ OneBot 11 事件/动作。
 *
 * 事件字段形状必须和插件侧 `lib/channels/onebot.js` 的 normalizeMessageEvent 对得上，
 * 那是插件的黄金契约（字段少一个，图片/语音/群名就会丢）。
 * 图片 / 语音 / 文件统一用 http 地址（本适配器的媒体端点），插件从那里取字节，
 * 所以不需要额外配任何 reader。
 */
import { createHash } from 'node:crypto';

/** 和 hook/reader 用的同一套算法：sha256 前 8 字节 % 2147483647 + 1。换算法 = 白名单全部失效。 */
export const onebotId = (value) => Number(createHash('sha256').update(String(value)).digest().readBigUInt64BE(0) % 2147483647n + 1n);

/** 群名去掉末尾的「 (1)」这类重名后缀再算 id（与 hook 的 conversationId 一致）。 */
export const cleanGroupName = (name) => String(name ?? '').replace(/\s*\(\d+\)\s*$/, '').trim();

/** 会话的数值 id：群按群显示名，私聊按 wxid。 */
export const conversationId = (threadId, groupName) => (String(threadId).includes('@chatroom')
	? onebotId(cleanGroupName(groupName || threadId))
	: onebotId(threadId));

/** 群的成员 id（fish-soul 用它区分同一群里不同人，和 hook 的算法一致）。 */
export const memberIdOf = (wxid) => createHash('sha256').update(`wechat-member:${wxid}`).digest('hex');

/** 事件 id：同一账号下同一条消息永远算出同一个值（用于去重）。 */
export const rawIdOf = (message) => createHash('sha256')
	.update([message.threadId, message.serverId ?? '', message.id ?? '', message.createdAt ?? ''].join('|'))
	.digest('hex');

const isSticker = (message) => message.type === 47 || (message.appMessageType === 47);

/** 正文占位：和 hook 的 push_payload 同一套文案。 */
function contentOf(message) {
	const body = typeof message.body === 'string' ? message.body.trim() : '';
	if (message.quote && typeof message.quote.embeddedText === 'string' && body === '') return '';
	if (message.type === 3) return '[图片]';
	if (isSticker(message)) return '[表情包：附件为静态画面或动画采样画面]';
	if (message.type === 34) return '[语音，尚未转写]';
	if (message.type === 49 && message.appMessageType === 57) return body || '[引用回复，正文为空]';
	if (message.type === 49 && message.appMessageType === 62) return '[拍一拍] 对方刚刚拍了拍你。';
	if (message.type === 49 && [19, 40].includes(message.appMessageType)) return '[合并转发聊天记录]';
	if (message.type === 49 && message.appMessageType === 6) return `[文件] ${message.fileName ?? ''}`.trim();
	return body;
}

/**
 * agent-wechat 的消息对象 → OneBot 11 事件。
 * @param {object} message 契约 §2.3 的消息对象（含 media[] 资产）
 * @param {object} ctx { selfId, groupName(threadId), resolvedConversationId(threadId), nicknameOf(wxid), mediaUrl(assetId) }
 */
export function toOneBotEvent(message, ctx) {
	if (!message || typeof message.threadId !== 'string') return null;
	if (message.direction === 'outgoing') return null; // 自己发的消息不回灌（fish-soul 会当成别人说的）
	if (message.recall) return null;
	const group = message.threadId.includes('@chatroom');
	const content = contentOf(message);
	if (content === '') return null;
	const target = ctx.resolvedConversationId(message.threadId);
	const userId = group ? onebotId(message.senderId ?? '') : onebotId(message.threadId);
	if (!Number.isSafeInteger(target) || !Number.isSafeInteger(userId)) return null;

	const segments = [{ type: 'text', data: { text: content } }];
	for (const asset of Array.isArray(message.media) ? message.media : []) {
		const kind = String(asset?.kind ?? '');
		if (kind === 'image' || kind === 'sticker') {
			segments.push({ type: 'image', data: { file: ctx.mediaUrl(asset.id, kind), media_id: asset.id, ...(kind === 'sticker' || isSticker(message) ? { media_kind: 'sticker' } : {}) } });
		} else if (kind === 'voice') {
			segments.push({ type: 'record', data: { file: ctx.mediaUrl(asset.id, kind), voice_id: asset.id, ...(asset.durationMs ? { duration: Math.round(asset.durationMs / 1000) } : {}) } });
		} else if (kind === 'file') {
			segments.push({ type: 'file', data: { id: asset.id, name: asset.filename ?? '', size: asset.byteLength ?? 0, file: ctx.mediaUrl(asset.id, kind) } });
		}
	}

	const event = {
		time: Math.floor(Date.parse(message.createdAt ?? '') / 1000) || Math.floor(Date.now() / 1000),
		self_id: ctx.selfId,
		post_type: 'message',
		message_type: group ? 'group' : 'private',
		sub_type: group ? 'normal' : 'friend',
		message_id: rawIdOf(message),
		user_id: userId,
		message: segments,
		raw_message: content,
		sender: { user_id: userId, nickname: ctx.nicknameOf(group ? message.senderId : message.threadId) || String(userId) },
		wx: {
			senderWxid: message.senderId ?? '',
			...(group ? { memberId: memberIdOf(message.senderId ?? '') } : {})
		}
	};
	if (group) {
		event.group_id = target;
		event.group_name = ctx.groupName(message.threadId) || String(target);
	}
	return event;
}

/**
 * OneBot 发送段 → agent-wechat 的发送步骤（按顺序执行）。
 * 文本先发（引用只能挂在第一条文本上），图片/语音各自上传后发送，表情按 id 发。
 * @returns {{steps: Array<object>, unsupported: string[]}}
 */
export function toNativeSteps(segments) {
	const steps = [];
	const unsupported = [];
	let text = '';
	let quote = null;
	for (const seg of Array.isArray(segments) ? segments : []) {
		const type = seg?.type;
		const data = seg?.data ?? {};
		if (type === 'text') { text += String(data.text ?? ''); continue; }
		if (type === 'at') { text += `@${String(data.name ?? data.qq ?? '')} `; continue; }
		if (type === 'reply') { quote = String(data.id ?? ''); continue; }
		if (type === 'image') { steps.push({ kind: 'image', ref: String(data.file ?? data.url ?? data.path ?? '') }); continue; }
		if (type === 'record') { steps.push({ kind: 'voice', ref: String(data.file ?? data.url ?? data.path ?? '') }); continue; }
		if (type === 'wechat_sticker') { steps.push({ kind: 'sticker', stickerId: String(data.id ?? '') }); continue; }
		if (type === 'file') { steps.push({ kind: 'file', ref: String(data.file ?? data.url ?? data.path ?? '') }); continue; }
		unsupported.push(String(type));
	}
	if (text.trim() !== '') steps.unshift({ kind: 'text', text, quoteId: quote });
	else if (quote !== null) steps.unshift({ kind: 'text', text: ' ', quoteId: quote });
	return { steps, unsupported };
}

/** base64:// / data: 或 http(s) 或本地文件路径 → {bytes, filename, contentType}；由调用方注入读取器。 */
export function mediaRefKind(ref) {
	if (/^base64:\/\//i.test(ref)) return 'base64';
	if (/^data:/i.test(ref)) return 'data';
	if (/^https?:\/\//i.test(ref)) return 'url';
	if (ref !== '') return 'path';
	return 'empty';
}
