/* eslint-disable @typescript-eslint/ban-ts-comment -- plain JS like the rest of wrx */
// @ts-nocheck — plain JS, like the rest of Workbench.
// Repo index refreshes, off the server's main thread (see RepoMemory.refresh in memory.js). Listing,
// reading, hashing and parsing a checkout takes seconds on a big repo, and on the main thread every
// request and live update waits for it. Each job opens its own connection to the index file; the
// main thread's connection reads the result once it's committed (WAL).
import { parentPort } from 'node:worker_threads';
import { listFiles, RepoMemory } from './memory.js';

parentPort.on('message', async ({ id, file, root }) => {
	let m;
	try {
		m = new RepoMemory(file, root);
		parentPort.postMessage({ id, result: m.apply(await listFiles(root)) });
	} catch (e) {
		parentPort.postMessage({ id, error: e?.message ?? String(e) });
	} finally {
		m?.close();
	}
});
