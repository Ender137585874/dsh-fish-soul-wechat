// 用 Node 内置 http 起 mock 的 agent-wechat /v1 服务端，验证 native-client 的协议细节。
// 直接跑：node test/native-client.test.mjs
import http from 'node:http';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';

import { NativeClient, NativeError } from '../src/native-client.mjs';

function json(res, value, status = 200) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

async function withServer(handler, run) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const record = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      requests.push(record);
      Promise.resolve()
        .then(() => handler(req, res, record))
        .catch((error) => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
          res.end(String(error && error.message ? error.message : error));
        });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await run({ baseUrl: `http://127.0.0.1:${port}/v1`, requests });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    delay(ms).then(() => {
      throw new Error(`测试超时：${label}`);
    }),
  ]);
}

function client(baseUrl, overrides = {}) {
  return new NativeClient({ baseUrl, token: 'tok-secret', accountId: 'acc', ...overrides });
}

test('① 鉴权头与账号前缀（accountId 需转义）', async () => {
  await withServer(
    (req, res) => {
      if (req.url === '/v1/status') return json(res, { state: 'ready', serverId: 'srv-1', version: '2.9.0' });
      if (req.url === '/v1/accounts/acc%2F1') {
        return json(res, { id: 'acc/1', ownUsername: 'wxid_me', authenticated: true, connection: { state: 'online' } });
      }
      if (req.url === '/v1/accounts/acc%2F1/contacts?limit=5&relation=friend&search=%E5%BC%A0') {
        return json(res, { items: [{ id: 'wxid_a' }] });
      }
      if (req.url === '/v1/accounts/acc%2F1/groups/g1') return json(res, { roomId: 'g1', displayName: '群一', name: '群一' });
      return json(res, { error: { code: 'not_found' } }, 404);
    },
    async ({ baseUrl, requests }) => {
      const api = client(baseUrl, { accountId: 'acc/1' });
      const status = await api.status();
      assert.equal(status.state, 'ready');
      assert.equal((await api.account()).ownUsername, 'wxid_me');
      assert.equal((await api.contacts({ limit: 5, relation: 'friend', search: '张' })).items.length, 1);
      assert.equal((await api.groupInfo('g1')).roomId, 'g1');

      for (const request of requests) assert.equal(request.headers.authorization, 'Bearer tok-secret');
      assert.deepEqual(
        requests.map((request) => request.url),
        [
          '/v1/status',
          '/v1/accounts/acc%2F1',
          '/v1/accounts/acc%2F1/contacts?limit=5&relation=friend&search=%E5%BC%A0',
          '/v1/accounts/acc%2F1/groups/g1',
        ],
      );
    },
  );
});

test('①b 缺字段 / 跟随重定向都要抛 NativeError', async () => {
  await withServer(
    (req, res) => {
      if (req.url === '/v1/status') return json(res, { state: 'ready' });
      if (req.url === '/v1/accounts/acc') {
        res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
        return res.end();
      }
      return json(res, { error: { code: 'not_found' } }, 404);
    },
    async ({ baseUrl }) => {
      const api = client(baseUrl);
      await assert.rejects(api.status(), (error) => {
        assert.ok(error instanceof NativeError);
        assert.equal(error.status, 502);
        assert.equal(error.code, 'invalid_response');
        assert.equal(error.path, '/status.version');
        return true;
      });
      // redirect: 'error' —— 不跟随，也不会把 Authorization 发到 Location
      await assert.rejects(api.account(), (error) => {
        assert.ok(error instanceof NativeError);
        assert.equal(error.status, 0);
        assert.equal(error.path, '/accounts/acc');
        return true;
      });
    },
  );
});

test('② SSE 多帧 + 心跳 + 游标提交', async () => {
  await withServer(
    (req, res) => {
      if (!req.url.startsWith('/v1/accounts/acc/events/stream')) return json(res, {}, 404);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': 心跳\n\n');
      res.write('id: 7\nevent: message\ndata: {"cursor":"7","kind":"message","data":{"id":"m1"}}\n\n');
      res.write('id: 8\ndata: {"cursor":"8","kind":"message","data":{"id":"m2"}}\n\n');
      // 保持连接，模拟长连接
    },
    async ({ baseUrl, requests }) => {
      const api = client(baseUrl);
      const seen = [];
      let handle = null;
      handle = api.subscribeEvents({
        after: '6',
        onEvent: (event) => {
          seen.push(event);
          if (event.cursor === '7') return true; // 返回 true 视同立刻 commit
          if (event.cursor === '8') {
            assert.equal(handle.cursor, '7'); // 上一帧已提交
            handle.stop();
            return false; // 不提交，验证停在 7
          }
          return false;
        },
      });
      await withTimeout(handle.done, 3000, 'SSE 消费');

      assert.equal(seen.length, 2);
      assert.deepEqual(seen[0], { cursor: '7', kind: 'message', data: { id: 'm1' } });
      assert.equal(handle.cursor, '7');
      // 心跳注释不产生事件；句柄的 commit() 提交最近一帧
      handle.commit();
      assert.equal(handle.cursor, '8');

      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, '/v1/accounts/acc/events/stream?after=6');
      assert.equal(requests[0].headers.accept, 'text/event-stream');
      assert.equal(requests[0].headers['last-event-id'], '6');
      assert.equal(requests[0].headers.authorization, 'Bearer tok-secret');
    },
  );
});

test('③ HTTP 410 直接停止，不重连也不跳游标', async () => {
  await withServer(
    (req, res) => json(res, { error: { code: 'event_cursor_expired' } }, 410),
    async ({ baseUrl, requests }) => {
      const api = client(baseUrl);
      const errors = [];
      const handle = api.subscribeEvents({
        after: '5',
        onEvent: () => {
          throw new Error('不应收到任何事件');
        },
        onError: (error) => errors.push(error),
      });
      await assert.rejects(withTimeout(handle.done, 3000, '410'), (error) => {
        assert.ok(error instanceof NativeError);
        assert.equal(error.status, 410);
        assert.equal(error.code, 'event_cursor_expired');
        return true;
      });
      assert.equal(errors.length, 1);
      assert.equal(handle.cursor, '5');
      await delay(150); // 超过 1s 退避以外的窗口由 requests 数量兜底
      assert.equal(requests.length, 1);
    },
  );
});

test('③b 流内 event: error + event_cursor_expired 也按 410 停止', async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('id: 9\ndata: {"cursor":"9","kind":"message","data":{"id":"m9"}}\n\n');
      res.write('event: error\ndata: {"error":{"code":"event_cursor_expired"}}\n\n');
    },
    async ({ baseUrl, requests }) => {
      const api = client(baseUrl);
      const errors = [];
      const handle = api.subscribeEvents({
        after: '8',
        onEvent: () => true,
        onError: (error) => errors.push(error),
      });
      await assert.rejects(withTimeout(handle.done, 3000, 'stream 410'), (error) => {
        assert.ok(error instanceof NativeError);
        assert.equal(error.status, 410);
        assert.equal(error.code, 'event_cursor_expired');
        return true;
      });
      assert.equal(errors.at(-1).status, 410);
      await delay(150);
      assert.equal(requests.length, 1);
    },
  );
});

test('④ 发送带 Idempotency-Key，5xx 时用原 key 反查（不重投）', async () => {
  await withServer(
    (req, res, record) => {
      if (req.method === 'POST' && req.url === '/v1/accounts/acc/sends') {
        const payload = JSON.parse(record.body.toString('utf8'));
        if (payload.text === 'boom') return json(res, { error: { code: 'service_unavailable' } }, 503);
        if (payload.text === 'bad') return json(res, { error: { code: 'invalid_text' } }, 400);
        return json(res, { id: 's-auto', state: 'accepted' });
      }
      if (req.method === 'GET' && req.url === '/v1/accounts/acc/sends/by-idempotency-key?key=k-fixed') {
        return json(res, { id: 's-found', state: 'accepted' });
      }
      return json(res, { error: { code: 'not_found' } }, 404);
    },
    async ({ baseUrl, requests }) => {
      const api = client(baseUrl);

      // 缺省 key：自动生成的 UUID 只能落在 ASCII 33..126
      assert.equal((await api.sendText('wxid_bob', '你好')).id, 's-auto');
      const autoKey = requests.at(-1).headers['idempotency-key'];
      assert.match(autoKey, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      // 5xx：只反查一次，用同一个 key，绝不重投
      const before = requests.length;
      const found = await api.send({ threadId: 'wxid_bob', text: 'boom' }, { key: 'k-fixed' });
      assert.equal(found.id, 's-found');
      const sent = requests.slice(before);
      assert.equal(sent.length, 2);
      assert.equal(sent[0].method, 'POST');
      assert.equal(sent[0].headers['idempotency-key'], 'k-fixed');
      assert.equal(sent[1].method, 'GET');
      assert.equal(sent[1].url, '/v1/accounts/acc/sends/by-idempotency-key?key=k-fixed');

      // 4xx 不是「结果未知」，直接抛，不反查
      const before400 = requests.length;
      await assert.rejects(api.send({ threadId: 'wxid_bob', text: 'bad' }, { key: 'k-bad' }), (error) => {
        assert.ok(error instanceof NativeError);
        assert.equal(error.status, 400);
        assert.equal(error.code, 'invalid_text');
        return true;
      });
      assert.equal(requests.length - before400, 1);

      // 超长文本/非法 key 在本地就失败，不发请求
      const beforeLocal = requests.length;
      await assert.rejects(api.sendText('wxid_bob', 'x'.repeat(65537)), (error) => {
        assert.equal(error.code, 'text_too_large');
        return true;
      });
      await assert.rejects(api.sendText('wxid_bob', 'hi', { quote: { messageId: 'm1', serverId: 'sv1' }, key: 'bad key' }), (error) => {
        assert.equal(error.code, 'invalid_idempotency_key');
        return true;
      });
      await assert.rejects(api.sendText('wxid_bob', 'x'.repeat(20000), { quote: { messageId: 'm1', serverId: 'sv1' } }), (error) => {
        assert.equal(error.code, 'quote_text_too_large');
        return true;
      });
      assert.equal(requests.length, beforeLocal);
    },
  );
});

test('④b 上传 multipart 字段名必须是 file，且校验 sha256/长度', async () => {
  const payload = Buffer.from('fake-png-bytes');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  await withServer(
    (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/accounts/acc/uploads') {
        return json(res, { id: 'src-1', byteLength: payload.length, sha256, contentType: 'image/png' });
      }
      return json(res, { error: { code: 'not_found' } }, 404);
    },
    async ({ baseUrl, requests }) => {
      const api = client(baseUrl);
      const source = await api.upload(payload, { filename: 'image.png', contentType: 'image/png' });
      assert.deepEqual(source, { id: 'src-1', byteLength: payload.length, sha256, contentType: 'image/png' });

      const request = requests[0];
      assert.match(request.headers['content-type'], /^multipart\/form-data; boundary=/);
      const body = request.body.toString('latin1');
      assert.ok(body.includes('name="file"'), '字段名必须是 file');
      assert.ok(body.includes('filename="image.png"'));
      assert.ok(body.includes('Content-Type: image/png'));
      assert.ok(body.includes('fake-png-bytes'));
    },
  );
});

test('④c 上传身份不符（sha256/长度）要抛错', async () => {
  const payload = Buffer.from('abc');
  await withServer(
    (req, res) => json(res, { id: 'src-2', byteLength: 999, sha256: 'f'.repeat(64), contentType: 'image/png' }),
    async ({ baseUrl }) => {
      const api = client(baseUrl);
      await assert.rejects(api.upload(payload, { filename: 'a.png', contentType: 'image/png' }), (error) => {
        assert.ok(error instanceof NativeError);
        assert.equal(error.status, 502);
        assert.equal(error.path, '/accounts/acc/uploads.byteLength');
        return true;
      });
    },
  );
});

test('⑤ 断线后按「已提交」游标重连', async () => {
  let connections = 0;
  await withServer(
    (req, res) => {
      connections += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (connections === 1) {
        res.write('id: 11\ndata: {"cursor":"11","kind":"message","data":{"id":"m11"}}\n\n');
        return res.end(); // 服务端主动断流
      }
      res.write('id: 12\ndata: {"cursor":"12","kind":"message","data":{"id":"m12"}}\n\n');
    },
    async ({ baseUrl, requests }) => {
      const api = client(baseUrl);
      const seen = [];
      let handle = null;
      handle = api.subscribeEvents({
        after: '10',
        onEvent: (event) => {
          seen.push(event.cursor);
          if (event.cursor === '12') handle.stop();
          return true;
        },
      });
      await withTimeout(handle.done, 5000, '断线重连');

      assert.deepEqual(seen, ['11', '12']);
      assert.equal(handle.cursor, '12');
      assert.equal(requests.length, 2);
      assert.equal(requests[1].url, '/v1/accounts/acc/events/stream?after=11');
      assert.equal(requests[1].headers['last-event-id'], '11');
    },
  );
});

test('⑥ 媒体三步：pending → transfer → job available → 下载内容', async () => {
  let mediaReads = 0;
  let jobReads = 0;
  await withServer(
    (req, res) => {
      if (req.url === '/v1/accounts/acc/messages/m1/media') {
        mediaReads += 1;
        return json(res, {
          items: [{ id: 'a1', kind: 'image', state: mediaReads === 1 ? 'pending' : 'available', byteLength: 5 }],
        });
      }
      if (req.url === '/v1/accounts/acc/messages/m1/media-transfers') {
        return json(res, { id: 'job1', kind: 'download', state: 'queued' });
      }
      if (req.url === '/v1/accounts/acc/jobs/job1') {
        jobReads += 1;
        return json(res, { id: 'job1', accountId: 'acc', kind: 'download', state: jobReads === 1 ? 'running' : 'available' });
      }
      if (req.url === '/v1/accounts/acc/media/a1/content') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': '5' });
        return res.end(Buffer.from('hello'));
      }
      return json(res, { error: { code: 'not_found' } }, 404);
    },
    async ({ baseUrl, requests }) => {
      const api = client(baseUrl);
      const result = await api.downloadMessageMedia('m1', { quality: 'original', pollIntervalMs: 5 });
      assert.equal(result.bytes.toString(), 'hello');
      assert.equal(result.asset.id, 'a1');
      assert.equal(result.asset.state, 'available');

      assert.deepEqual(
        requests.map((request) => `${request.method} ${request.url}`),
        [
          'GET /v1/accounts/acc/messages/m1/media',
          'POST /v1/accounts/acc/messages/m1/media-transfers',
          'GET /v1/accounts/acc/jobs/job1',
          'GET /v1/accounts/acc/jobs/job1',
          'GET /v1/accounts/acc/messages/m1/media',
          'GET /v1/accounts/acc/media/a1/content',
        ],
      );
      const transfer = requests[1];
      assert.deepEqual(JSON.parse(transfer.body.toString('utf8')), { messageId: 'm1', quality: 'original', assetId: 'a1' });
      assert.match(transfer.headers['idempotency-key'], /^[0-9a-f-]{36}$/);
    },
  );
});
