/**
 * media-server.mjs —— 给 fish-soul 取媒体用的小 HTTP 服务。
 *
 * 为什么需要它：fish-soul 的入站下载器只认 http(s) / base64，
 * 而 agent-wechat 的媒体只能通过 `/media/{assetId}/content` 以字节形式取。
 * 这里把每个资产转成一个 http 地址，事件里直接带上（`?ct=` 是给下载器定 Content-Type 用的）。
 */
import { createServer } from 'node:http';

const MAX_CACHE = 60;

export function createMediaServer({ host, port, token = '', fetchBytes, log }) {
	/** assetId → { bytes, contentType, at } */
	const cache = new Map();
	/** 真正 listen 上的端口（传 0 时由系统分配）。 */
	let boundPort = port;

	const remember = (key, value) => {
		cache.set(key, value);
		if (cache.size > MAX_CACHE) {
			const oldest = cache.keys().next().value;
			cache.delete(oldest);
		}
		return value;
	};

	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url ?? '/', 'http://127.0.0.1');
			if (token !== '' && url.searchParams.get('token') !== token) {
				res.writeHead(403).end('forbidden');
				return;
			}
			const m = /^\/media\/([A-Za-z0-9_-]{1,200})$/.exec(url.pathname);
			if (m === null) { res.writeHead(404).end('not found'); return; }
			const assetId = m[1];
			const hit = cache.get(assetId);
			const fromQuery = url.searchParams.get('ct');
			if (hit !== undefined) {
				log?.('info', `[media] 命中缓存 ${assetId} → ${hit.bytes.length}B`);
				res.writeHead(200, { 'Content-Type': fromQuery || hit.contentType, 'Content-Length': hit.bytes.length }).end(hit.bytes);
				return;
			}
			// fetchBytes 可以只回 Buffer，也可以回 { bytes, contentType }（后者更准，优先用它）。
			const got = await fetchBytes(assetId);
			const bytes = Buffer.isBuffer(got) ? got : got?.bytes;
			if (!bytes || bytes.length === 0) {
				log?.('warn', `[media] ${assetId} 取不到字节`);
				res.writeHead(502).end('media unavailable');
				return;
			}
			const contentType = fromQuery || got?.contentType || 'application/octet-stream';
			remember(assetId, { bytes, contentType, at: Date.now() });
			log?.('info', `[media] 下发 ${assetId} → ${bytes.length}B ${contentType}`);
			res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': bytes.length }).end(bytes);
		} catch (error) {
			log?.('warn', `[media] 取媒体失败：${String(error instanceof Error ? error.message : error)}`);
			if (!res.headersSent) res.writeHead(500).end('media error');
		}
	});

	return {
		listen() {
			return new Promise((resolve, reject) => {
				server.once('error', reject);
				server.listen(port, host, () => {
					const at = server.address();
					// port 0 = 随机端口（测试用）：记下真实端口，urlOf 才拼得对。
					if (typeof at === 'object' && at !== null) boundPort = at.port;
					log?.('info', `[media] 媒体端点 http://${host}:${boundPort}/media/<assetId>`);
					resolve(at);
				});
			});
		},
		/** 事件里用的地址。 */
		urlOf(assetId, contentType) {
			const q = contentType ? `?ct=${encodeURIComponent(contentType)}` : '';
			return `http://${host}:${boundPort}/media/${assetId}${q}`;
		},
		address() { return server.address(); },
		async close() { await new Promise((resolve) => server.close(() => resolve())); }
	};
}
