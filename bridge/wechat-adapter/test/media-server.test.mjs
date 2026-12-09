/**
 * media-server.test.mjs —— 入站媒体用 http 地址交给 fish-soul（它只认 http/base64）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMediaServer } from '../src/media-server.mjs';

const start = async (over = {}) => {
	const calls = [];
	const server = createMediaServer({
		host: '127.0.0.1',
		port: 0,
		fetchBytes: async (id) => { calls.push(id); return { bytes: Buffer.from(`bytes:${id}`), contentType: 'image/png' }; },
		...over
	});
	await server.listen();
	const { port } = server.address();
	return { server, base: `http://127.0.0.1:${port}`, calls };
};

test('按 assetId 回字节，带 Content-Type', async () => {
	const { server, base, calls } = await start();
	const res = await fetch(`${base}/media/abc123`);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('content-type'), 'image/png');
	assert.equal(await res.text(), 'bytes:abc123');
	assert.deepEqual(calls, ['abc123']);
	// 第二次走缓存，不再问后端
	await fetch(`${base}/media/abc123`).then((r) => r.text());
	assert.deepEqual(calls, ['abc123']);
	await server.close();
});

test('?ct= 可以覆盖 Content-Type（语音要标成 audio）', async () => {
	const { server, base } = await start({ fetchBytes: async () => Buffer.from('silk') });
	const url = `${base}/media/x?ct=${encodeURIComponent('audio/silk')}`;
	const res = await fetch(url);
	assert.equal(res.headers.get('content-type'), 'audio/silk');
	await server.close();
});

test('取不到字节回 502，路径不对回 404', async () => {
	const { server, base } = await start({ fetchBytes: async () => null });
	assert.equal((await fetch(`${base}/media/abc`)).status, 502);
	assert.equal((await fetch(`${base}/nope`)).status, 404);
	await server.close();
});

test('配了 token 就必须带', async () => {
	const { server, base } = await start({ token: 't0k' });
	assert.equal((await fetch(`${base}/media/abc`)).status, 403);
	assert.equal((await fetch(`${base}/media/abc?token=t0k`)).status, 200);
	await server.close();
});

test('urlOf 拼出来的地址能直接取', async () => {
	const { server } = await start();
	const url = server.urlOf('xyz', 'image/jpeg');
	const res = await fetch(url);
	assert.equal(res.status, 200);
	assert.equal(await res.text(), 'bytes:xyz');
	await server.close();
});
