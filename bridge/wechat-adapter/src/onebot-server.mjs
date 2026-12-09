/**
 * onebot-server.mjs —— OneBot 11 反向/正向 WebSocket 服务端（微信侧的「协议端」本体）。
 *
 * 行为对齐常见 OneBot 11 实现：
 *  - 多个客户端可以同时连（fish-soul 是其中一个），事件向所有客户端广播；
 *  - 客户端发来的动作只交给 onAction 处理一次，回执按原样带回 echo。
 *  - 连上立刻发一条 meta_event/lifecycle/connect，fish-soul 靠它拿 self_id。
 */
import { WebSocketServer, WebSocket } from 'ws';

export function createOneBotServer({ host, port, accessToken = '', selfIdOf, onAction, log }) {
	const wss = new WebSocketServer({ host, port, maxPayload: 32 * 1024 * 1024 });
	const clients = new Set();
	let seq = 0;
	/** 端口传 0 时用真实端口（测试就靠这个）。 */
	const listening = new Promise((resolve, reject) => {
		if (wss.address() !== null) { resolve(); return; }
		wss.once('listening', () => resolve());
		wss.once('error', (error) => reject(error));
	});
	listening.catch(() => {});
	wss.on('error', (error) => log?.('warn', `[onebot] 服务端口错误：${error?.message ?? error}`));

	const authorized = (req) => {
		if (accessToken === '') return true;
		const header = String(req.headers.authorization ?? '');
		if (header === `Bearer ${accessToken}` || header === `Token ${accessToken}`) return true;
		const url = new URL(req.url ?? '/', 'http://127.0.0.1');
		return url.searchParams.get('access_token') === accessToken;
	};

	wss.on('connection', (socket, req) => {
		if (authorized(req) !== true) {
			socket.close(1008, 'unauthorized');
			return;
		}
		clients.add(socket);
		log?.('info', `[onebot] 客户端接入（当前 ${clients.size} 个）`);
		const selfId = selfIdOf();
		if (Number.isSafeInteger(selfId) && selfId > 0) {
			socket.send(JSON.stringify({
				time: Math.floor(Date.now() / 1000),
				self_id: selfId,
				post_type: 'meta_event',
				meta_event_type: 'lifecycle',
				sub_type: 'connect'
			}));
		}
		socket.on('message', async (raw) => {
			let frame = null;
			try { frame = JSON.parse(String(raw)); } catch { return; }
			if (!frame || typeof frame.action !== 'string') return;
			const echo = frame.echo;
			try {
				const data = await onAction(frame.action, frame.params ?? {});
				socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: data ?? null, ...(echo !== undefined ? { echo } : {}) }));
			} catch (error) {
				const retcode = Number.isInteger(error?.retcode) ? error.retcode : 200;
				const wording = String(error instanceof Error ? error.message : error);
				log?.('warn', `[onebot] 动作 ${frame.action} 失败：${wording}`);
				socket.send(JSON.stringify({ status: 'failed', retcode, data: null, wording, ...(echo !== undefined ? { echo } : {}) }));
			}
		});
		socket.on('close', () => {
			clients.delete(socket);
			log?.('info', `[onebot] 客户端断开（剩 ${clients.size} 个）`);
		});
		socket.on('error', (error) => log?.('warn', `[onebot] socket 错误：${error?.message ?? error}`));
	});

	return {
		/** 广播一个事件；返回送到几个客户端。 */
		broadcast(event) {
			const text = JSON.stringify(event);
			let sent = 0;
			for (const socket of clients) {
				if (socket.readyState !== WebSocket.OPEN) continue;
				try { socket.send(text); sent++; } catch { /* 断了的会在 close 里清掉 */ }
			}
			return sent;
		},
		get clients() { return clients.size; },
		/** 等端口真的 listen 上（传 port 0 时配合 address() 用）。 */
		ready() { return listening; },
		address() { return wss.address(); },
		async close() {
			// 先 terminate：close() 会等所有连接断开，挂着不发话的客户端能把关服拖住。
			for (const socket of clients) { try { socket.terminate(); } catch { /* 忽略 */ } }
			clients.clear();
			await new Promise((resolve) => wss.close(() => resolve()));
		},
		/** 动作回执里的 seq（保留给需要主动调的调用方） */
		nextSeq() { return ++seq; }
	};
}
