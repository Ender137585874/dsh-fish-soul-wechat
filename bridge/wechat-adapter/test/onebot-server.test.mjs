/**
 * onebot-server.test.mjs —— OneBot 11 门面：接入、生命周期、动作回执、广播。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';

import { createOneBotServer } from '../src/onebot-server.mjs';

const startServer = async (over = {}) => {
	const server = createOneBotServer({ host: '127.0.0.1', port: 0, selfIdOf: () => 42, onAction: async () => ({}), ...over });
	await server.ready();
	const { port } = server.address();
	return { server, url: `ws://127.0.0.1:${port}` };
};

/**
 * 连上并**在建立连接前**就把 message 监听挂好。
 * 单发 `await open(); await once('message')` 会漏帧：lifecycle 和 open 可能在同一轮事件里到。
 */
const connect = (url, headers = {}) => new Promise((resolve, reject) => {
	const socket = new WebSocket(url, { headers });
	const queue = [];
	const waiters = [];
	socket.on('message', (raw) => {
		const frame = JSON.parse(String(raw));
		const waiter = waiters.shift();
		if (waiter !== undefined) waiter.resolve(frame);
		else queue.push(frame);
	});
	socket.on('error', (error) => { for (const w of waiters.splice(0)) w.reject(error); });
	socket.once('open', () => resolve({
		socket,
		next: (label = '帧') => new Promise((res, rej) => {
			if (queue.length > 0) { res(queue.shift()); return; }
			const timer = setTimeout(() => rej(new Error(`等 ${label} 超时（服务端没发出来）`)), 3000);
			waiters.push({
				resolve: (frame) => { clearTimeout(timer); res(frame); },
				reject: (error) => { clearTimeout(timer); rej(error); }
			});
		})
	}));
	socket.once('error', reject);
});

/** 不管测试怎么挂，最后都把 socket 和服务收干净，否则进程不退出。 */
const closeAll = async (clients, server) => {
	for (const c of clients) { try { c.socket.terminate(); } catch { /* 忽略 */ } }
	await server.close();
};

test('连上先收到 meta_event/lifecycle/connect', async () => {
	const { server, url } = await startServer();
	const client = await connect(url);
	const frame = await client.next('lifecycle');
	assert.equal(frame.post_type, 'meta_event');
	assert.equal(frame.meta_event_type, 'lifecycle');
	assert.equal(frame.sub_type, 'connect');
	assert.equal(frame.self_id, 42);
	await closeAll([client], server);
});

test('动作回执带 echo，失败回 retcode/wording', async () => {
	const { server, url } = await startServer({
		onAction: async (action) => {
			if (action === 'boom') throw Object.assign(new Error('炸了'), { retcode: 1400 });
			return { ok: true };
		}
	});
	const client = await connect(url);
	await client.next('lifecycle');
	client.socket.send(JSON.stringify({ action: 'get_login_info', params: {}, echo: 'e1' }));
	const ok = await client.next('动作回执');
	assert.deepEqual(ok, { status: 'ok', retcode: 0, data: { ok: true }, echo: 'e1' });
	client.socket.send(JSON.stringify({ action: 'boom', params: {}, echo: 'e2' }));
	const bad = await client.next('失败回执');
	assert.equal(bad.status, 'failed');
	assert.equal(bad.retcode, 1400);
	assert.equal(bad.wording, '炸了');
	assert.equal(bad.echo, 'e2');
	await closeAll([client], server);
});

test('动作的参数原样交给 onAction', async () => {
	let seen = null;
	const { server, url } = await startServer({ onAction: async (action, params) => { seen = { action, params }; return null; } });
	const client = await connect(url);
	await client.next('lifecycle');
	client.socket.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: 7, message: [{ type: 'text', data: { text: 'hi' } }] } }));
	const frame = await client.next('动作回执');
	assert.equal(frame.status, 'ok');
	assert.deepEqual(seen, { action: 'send_private_msg', params: { user_id: 7, message: [{ type: 'text', data: { text: 'hi' } }] } });
	await closeAll([client], server);
});

test('广播发给所有在线的客户端，断线后不再算', async () => {
	const { server, url } = await startServer();
	const a = await connect(url);
	const b = await connect(url);
	await a.next('lifecycle');
	await b.next('lifecycle');
	const event = { post_type: 'message', message_id: 'm1', self_id: 42 };
	assert.equal(server.broadcast(event), 2);
	assert.deepEqual(await a.next('广播'), event);
	assert.deepEqual(await b.next('广播'), event);
	a.socket.close();
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(server.clients, 1);
	assert.equal(server.broadcast(event), 1);
	await closeAll([a, b], server);
});

test('配了 accessToken 就只认对的令牌', async () => {
	const { server, url } = await startServer({ accessToken: 'sekrit' });
	// 令牌不对：连上就被 1008 关掉，收不到 lifecycle（close 可能在 open 前就发生，所以两个事件都听）。
	const refused = await new Promise((resolve) => {
		const socket = new WebSocket(`${url}?access_token=nope`);
		let gotFrame = false;
		socket.on('message', () => { gotFrame = true; });
		socket.on('close', () => resolve(gotFrame));
		socket.on('error', () => resolve(gotFrame));
		setTimeout(() => { try { socket.terminate(); } catch { /* 忽略 */ } resolve(gotFrame); }, 3000);
	});
	assert.equal(refused, false);

	const good = await connect(url, { authorization: 'Bearer sekrit' });
	assert.equal((await good.next('lifecycle')).meta_event_type, 'lifecycle');
	await closeAll([good], server);
});
