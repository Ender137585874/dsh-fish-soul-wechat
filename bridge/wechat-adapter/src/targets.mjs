/**
 * targets.mjs —— OneBot 数字 id ↔ 微信 threadId 的对照表。
 *
 * OneBot 动作里只有数字 id（user_id / group_id），而 agent-wechat 要的是 wxid / xxx@chatroom，
 * 哈希又不可逆，所以必须在收到消息和拉联系人时把对照关系记下来并落盘。
 * 记漏的后果：对方能发进来，但我们发不出去（动作里反查不到 threadId）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export class TargetBook {
	/** @param {string} file 落盘路径（state/targets.json） */
	constructor(file, log) {
		this.file = file;
		this.log = log;
		/** @type {Map<number, {threadId: string, name: string}>} */
		this.privates = new Map();
		/** @type {Map<number, {threadId: string, name: string}>} */
		this.groups = new Map();
		this.load();
	}

	load() {
		if (!existsSync(this.file)) return;
		try {
			const j = JSON.parse(readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
			for (const [id, item] of Object.entries(j.privates ?? {})) this.privates.set(Number(id), item);
			for (const [id, item] of Object.entries(j.groups ?? {})) this.groups.set(Number(id), item);
		} catch (error) {
			this.log?.('warn', `[targets] 对照表读不出来（忽略，重新积累）：${error?.message ?? error}`);
		}
	}

	save() {
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			writeFileSync(this.file, JSON.stringify({
				version: 1,
				privates: Object.fromEntries(this.privates),
				groups: Object.fromEntries(this.groups)
			}, null, '\t'));
		} catch (error) {
			this.log?.('warn', `[targets] 对照表写入失败：${error?.message ?? error}`);
		}
	}

	rememberPrivate(id, threadId, name) {
		const cur = this.privates.get(id);
		if (cur && cur.threadId === threadId && cur.name === name) return false;
		this.privates.set(id, { threadId, name: name || cur?.name || threadId });
		return true;
	}

	rememberGroup(id, threadId, name) {
		const cur = this.groups.get(id);
		if (cur && cur.threadId === threadId && cur.name === name) return false;
		this.groups.set(id, { threadId, name: name || cur?.name || threadId });
		return true;
	}

	/** 反查：数字 id → {threadId, group}；查不到返回 null。 */
	lookup(id, group) {
		const hit = (group ? this.groups : this.privates).get(Number(id));
		return hit === undefined ? null : { threadId: hit.threadId, group };
	}

	listPrivates() { return [...this.privates.entries()].map(([id, item]) => ({ id, ...item })); }
	listGroups() { return [...this.groups.entries()].map(([id, item]) => ({ id, ...item })); }
}
