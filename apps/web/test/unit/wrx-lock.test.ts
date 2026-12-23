import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('@corpus/db', () => ({ optionalEnv: () => undefined, schema: {}, db: {} }));

// Workbench keeps each user's state under WRX_DATA, read when index.js loads.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrx-lock-'));
process.env.WRX_DATA = dir;
const { host } = await import('../../src/lib/server/wrx/index.js');
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const lockFor = (user: string, pid: number) => {
	fs.mkdirSync(path.join(dir, user), { recursive: true });
	fs.writeFileSync(path.join(dir, user, 'server.lock'), String(pid));
};

describe('Workbench data lock', () => {
	// Only Linux can tell what the PID now runs (/proc); elsewhere a live PID keeps the lock.
	it.runIf(fs.existsSync('/proc/self'))(
		'takes over a lock whose PID now runs something other than Node',
		() => {
			lockFor('reused', 1); // init
			expect(() => host('reused')).not.toThrow();
			expect(fs.readFileSync(path.join(dir, 'reused', 'server.lock'), 'utf8')).toBe(
				String(process.pid)
			);
		}
	);

	it('takes over a lock whose process is gone', () => {
		lockFor('gone', 99999999);
		expect(() => host('gone')).not.toThrow();
	});

	it('refuses a lock held by a live Node process', () => {
		lockFor('held', process.ppid); // the test runner, which is Node
		expect(() => host('held')).toThrow(/Another Workbench host is using .*PID/);
	});
});
