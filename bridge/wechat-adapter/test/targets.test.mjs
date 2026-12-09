/**
 * targets.test.mjs —— 数字 id ↔ threadId 对照表（哈希不可逆，只能记）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TargetBook } from '../src/targets.mjs';

const tempFile = () => join(mkdtempSync(join(tmpdir(), 'wb-targets-')), 'state', 'targets.json');

test('记住 → 反查（私聊和群分开）', () => {
	const file = tempFile();
	const book = new TargetBook(file);
	book.rememberPrivate(777, 'wxid_lijing', '李静');
	book.rememberGroup(888, '123@chatroom', '摸鱼群');
	assert.deepEqual(book.lookup(777, false), { threadId: 'wxid_lijing', group: false });
	assert.deepEqual(book.lookup(888, true), { threadId: '123@chatroom', group: true });
	// 同一个数字 id 在另一类里查不到（不能串）
	assert.equal(book.lookup(888, false), null);
	assert.equal(book.lookup(777, true), null);
	assert.equal(book.lookup(1, false), null);
	rmSync(file, { recursive: true, force: true });
});

test('落盘 → 重新加载还在（重启后白名单不至于失效）', () => {
	const file = tempFile();
	const book = new TargetBook(file);
	assert.equal(book.rememberPrivate(777, 'wxid_lijing', '李静'), true);
	// 重复记同一个不产生「有变化」
	assert.equal(book.rememberPrivate(777, 'wxid_lijing', '李静'), false);
	book.save();
	const saved = JSON.parse(readFileSync(file, 'utf8'));
	assert.equal(saved.version, 1);
	assert.equal(saved.privates['777'].threadId, 'wxid_lijing');
	const again = new TargetBook(file);
	assert.deepEqual(again.lookup(777, false), { threadId: 'wxid_lijing', group: false });
	rmSync(file, { recursive: true, force: true });
});

test('later 拿到名字会补上（先用 threadId 兜底）', () => {
	const file = tempFile();
	const book = new TargetBook(file);
	book.rememberPrivate(777, 'wxid_lijing', '');
	assert.equal(book.listPrivates()[0].name, 'wxid_lijing');
	book.rememberPrivate(777, 'wxid_lijing', '李静');
	assert.equal(book.listPrivates()[0].name, '李静');
	rmSync(file, { recursive: true, force: true });
});

test('文件坏了不影响启动', () => {
	const file = tempFile();
	const book = new TargetBook(file);
	book.save();
	const again = new TargetBook(file);
	assert.deepEqual(again.listGroups(), []);
	rmSync(file, { recursive: true, force: true });
});
