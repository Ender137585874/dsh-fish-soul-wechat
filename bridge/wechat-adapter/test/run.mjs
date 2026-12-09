/**
 * run.mjs —— 依次跑 test/ 下所有 *.test.mjs（每个文件一个 node 进程，互不干扰）。
 *
 *   npm test
 */
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort();
if (files.length === 0) {
	console.error('test/ 下没有 *.test.mjs');
	process.exit(1);
}

let failed = 0;
for (const file of files) {
	process.stdout.write(`\n=== ${file} ===\n`);
	const result = spawnSync(process.execPath, [join(dir, file)], { stdio: 'inherit' });
	if (result.status !== 0) failed++;
}

process.stdout.write(failed === 0
	? `\n全部通过（${files.length} 个测试文件）\n`
	: `\n有 ${failed}/${files.length} 个测试文件失败\n`);
process.exit(failed === 0 ? 0 : 1);
