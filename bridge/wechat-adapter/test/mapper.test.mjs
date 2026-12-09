/**
 * mapper.test.mjs —— 事件形状必须和插件侧 normalizeMessageEvent 逐字对齐，
 * 因为 fish-soul 的微信渠道就是照那个形状写的。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { onebotId, cleanGroupName, conversationId, memberIdOf, toOneBotEvent, toNativeSteps, mediaRefKind } from '../src/mapper.mjs';

const hashId = (v) => Number(createHash('sha256').update(v).digest().readBigUInt64BE(0) % 2147483647n + 1n);

test('onebotId 和 hook/reader 同一套算法', () => {
	assert.equal(onebotId('wxid_abc'), hashId('wxid_abc'));
	// 李静那个已知 id：算法一改，白名单就全失效。
	assert.equal(onebotId('wxid_lijing'), hashId('wxid_lijing'));
	assert.ok(Number.isSafeInteger(onebotId('x')));
});

test('群名去掉重名后缀再算 id', () => {
	assert.equal(cleanGroupName('摸鱼群 (2)'), '摸鱼群');
	assert.equal(cleanGroupName('摸鱼群'), '摸鱼群');
	assert.equal(cleanGroupName(''), '');
	assert.equal(conversationId('123@chatroom', '摸鱼群 (2)'), onebotId('摸鱼群'));
	assert.equal(conversationId('wxid_abc'), onebotId('wxid_abc'));
});

test('群成员 id 用 wechat-member: 前缀', () => {
	assert.equal(memberIdOf('wxid_abc'), createHash('sha256').update('wechat-member:wxid_abc').digest('hex'));
});

const ctx = (over = {}) => ({
	selfId: 42,
	groupName: (tid) => `群-${tid}`,
	resolvedConversationId: (tid) => conversationId(tid, `群-${tid}`),
	nicknameOf: (wxid) => `昵称-${wxid}`,
	mediaUrl: (id, kind) => `http://127.0.0.1:11230/media/${id}${kind ? `?ct=${kind}` : ''}`,
	...over
});

test('私聊文本事件：字段与 hook 一致', () => {
	const event = toOneBotEvent({
		id: 'm1',
		threadId: 'wxid_abc',
		senderId: 'wxid_abc',
		direction: 'incoming',
		type: 1,
		body: '在吗',
		createdAt: '2026-12-09T10:00:00.000Z'
	}, ctx());
	assert.equal(event.post_type, 'message');
	assert.equal(event.message_type, 'private');
	assert.equal(event.sub_type, 'friend');
	assert.equal(event.self_id, 42);
	assert.equal(event.user_id, onebotId('wxid_abc'));
	assert.equal(event.raw_message, '在吗');
	assert.deepEqual(event.message, [{ type: 'text', data: { text: '在吗' } }]);
	assert.equal(event.group_id, undefined);
	assert.equal(event.sender.nickname, '昵称-wxid_abc');
	assert.equal(event.wx.senderWxid, 'wxid_abc');
	assert.equal(event.time, Math.floor(Date.parse('2026-12-09T10:00:00.000Z') / 1000));
});

test('群消息：group_id 用群名哈希，群成员 id 用成员哈希', () => {
	const event = toOneBotEvent({
		id: 'm2',
		threadId: '123@chatroom',
		senderId: 'wxid_bob',
		direction: 'incoming',
		type: 1,
		body: '大家好',
		createdAt: '2026-12-09T10:00:00.000Z'
	}, ctx());
	assert.equal(event.message_type, 'group');
	assert.equal(event.group_id, onebotId('群-123@chatroom'));
	assert.equal(event.user_id, onebotId('wxid_bob'));
	assert.equal(event.group_name, '群-123@chatroom');
	assert.equal(event.wx.memberId, memberIdOf('wxid_bob'));
});

test('图片 / 语音 / 文件走媒体端点，表情带 media_kind', () => {
	const event = toOneBotEvent({
		id: 'm3',
		threadId: 'wxid_abc',
		senderId: 'wxid_abc',
		type: 3,
		createdAt: '2026-12-09T10:00:00.000Z',
		media: [
			{ id: 'a'.repeat(32), kind: 'image' },
			{ id: 'b'.repeat(32), kind: 'voice', durationMs: 2500 },
			{ id: 'c'.repeat(32), kind: 'file', filename: 'x.pdf', byteLength: 10 }
		]
	}, ctx());
	const [text, image, record, file] = event.message;
	assert.equal(text.data.text, '[图片]');
	assert.equal(image.type, 'image');
	assert.match(image.data.file, /^http:\/\/127\.0\.0\.1:11230\/media\/a{32}\?ct=image$/);
	assert.equal(record.type, 'record');
	assert.equal(record.data.duration, 3);
	assert.match(record.data.file, /\?ct=voice$/);
	assert.equal(file.type, 'file');
	assert.equal(file.data.name, 'x.pdf');
});

test('自己发的、撤回的、空内容的不产生事件', () => {
	const base = { id: 'm', threadId: 'wxid_abc', senderId: 'wxid_abc', type: 1, body: 'hi' };
	assert.equal(toOneBotEvent({ ...base, direction: 'outgoing' }, ctx()), null);
	assert.equal(toOneBotEvent({ ...base, recall: true }, ctx()), null);
	assert.equal(toOneBotEvent({ ...base, body: '   ' }, ctx()), null);
	assert.equal(toOneBotEvent(null, ctx()), null);
});

test('发送段 → 原生步骤', () => {
	const { steps, unsupported } = toNativeSteps([
		{ type: 'reply', data: { id: 'q1' } },
		{ type: 'text', data: { text: '看图' } },
		{ type: 'image', data: { file: 'base64://AAAA' } },
		{ type: 'wechat_sticker', data: { id: 'f'.repeat(64) } },
		{ type: 'record', data: { file: 'http://127.0.0.1:11230/media/x' } },
		{ type: 'at', data: { name: '小明' } }
	]);
	assert.deepEqual(steps.map((s) => s.kind), ['text', 'image', 'sticker', 'voice']);
	// @ 没有原生等价物，折进文字里（宁可多个 @ 前缀，也别丢内容）
	assert.equal(steps[0].text, '看图@小明 ');
	assert.equal(steps[0].quoteId, 'q1');
	assert.deepEqual(unsupported, []);
	assert.equal(steps[1].ref, 'base64://AAAA');
	assert.equal(steps[2].stickerId, 'f'.repeat(64));
});

test('只有引用没有文字时补一个空格（原生不允许空文本发送）', () => {
	const { steps } = toNativeSteps([{ type: 'reply', data: { id: 'q1' } }]);
	assert.equal(steps.length, 1);
	assert.equal(steps[0].kind, 'text');
	assert.equal(steps[0].text, ' ');
});

test('mediaRefKind 分类', () => {
	assert.equal(mediaRefKind('base64://AAA'), 'base64');
	assert.equal(mediaRefKind('data:image/png;base64,AAA'), 'data');
	assert.equal(mediaRefKind('https://x/y.jpg'), 'url');
	assert.equal(mediaRefKind('C:\\tmp\\a.jpg'), 'path');
	assert.equal(mediaRefKind(''), 'empty');
});
