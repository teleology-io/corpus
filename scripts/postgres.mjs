// Local Postgres for `make dev`, with no Docker: real Postgres 17 binaries from the
// @embedded-postgres/* packages, run with pg_ctl as a background server (like `docker compose up -d`)
// on DATABASE_URL's port, with its data in .corpus/postgres.
//
//   node scripts/postgres.mjs start   start it (creating it the first time), wait until it answers
//   node scripts/postgres.mjs stop    stop it (keeps the data)
//
// The first start copies every database out of the old Docker volume when there is one: pg_dump
// in the container, restore here, then exact row counts and sequence values compared table by
// table. Anything off and it stops with Docker untouched. The dumps stay in .corpus/backups and
// the Docker volume is never deleted, so `CORPUS_DB=docker make dev` still runs the old setup.
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { appendFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const ROOT = path.resolve(import.meta.dirname, '..');
const STATE = path.join(ROOT, '.corpus');
const DATA = path.join(STATE, 'postgres');
const LOG = path.join(STATE, 'postgres.log');
// Written once the Docker copy is done (or found nothing to copy), so a later reset never re-imports.
const COPIED = path.join(STATE, 'copied-from-docker.json');

const require = createRequire(path.join(ROOT, 'packages/db/package.json'));
const postgres = require('postgres');
const { config } = require('dotenv');
config({ path: path.join(ROOT, '.env'), quiet: true });

const url = new URL(process.env.DATABASE_URL ?? 'postgres://corpus:corpus@localhost:5431/corpus');
const USER = decodeURIComponent(url.username);
const PASSWORD = decodeURIComponent(url.password);
const PORT = Number(url.port || 5432);
const DB = url.pathname.slice(1);

const fail = (msg) => {
	console.error(`\n  ${msg.replaceAll('\n', '\n  ')}\n`);
	process.exit(1);
};

const pkg = `@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
let bin;
try {
	bin = await import(require.resolve(pkg));
} catch {
	fail(
		`No bundled Postgres for ${process.platform}-${process.arch} (${pkg}). Run \`pnpm install\`, or use Docker: CORPUS_DB=docker make dev`
	);
}

/** Runs a command, returning { code, out, err }. */
function run(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: ROOT, ...opts });
	return {
		code: r.error ? -1 : r.status,
		out: r.stdout ?? '',
		err: r.stderr || r.error?.message || ''
	};
}

const pgCtl = (...args) => run(bin.pg_ctl, args);
const running = (dir) =>
	existsSync(path.join(dir, 'PG_VERSION')) && pgCtl('status', '-D', dir).code === 0;

/** initdb into `dir` with DATABASE_URL's user and password, listening on localhost:`port` only. */
async function init(dir, port) {
	await rm(dir, { recursive: true, force: true });
	await mkdir(STATE, { recursive: true });
	const pw = path.join(STATE, '.pwfile');
	await writeFile(pw, PASSWORD, { mode: 0o600 });
	try {
		const base = ['-D', dir, '-U', USER, `--pwfile=${pw}`, '--auth=scram-sha-256', '-E', 'UTF8'];
		// Docker's Postgres used en_US.utf8. Not every machine has that locale, so fall back to C.
		let r = run(bin.initdb, [...base, '--locale=en_US.UTF-8']);
		if (r.code !== 0) {
			await rm(dir, { recursive: true, force: true });
			r = run(bin.initdb, [...base, '--locale=C']);
		}
		if (r.code !== 0) fail(`initdb failed:\n${r.err || r.out}`);
	} finally {
		await rm(pw, { force: true });
	}
	await appendFile(
		path.join(dir, 'postgresql.conf'),
		`\n# Corpus\nport = ${port}\nlisten_addresses = 'localhost'\nunix_socket_directories = ''\n`
	);
}

function start(dir, port) {
	if (running(dir)) return;
	const r = pgCtl('start', '-D', dir, '-l', LOG, '-w', '-t', '60', '-o', `-p ${port}`);
	if (r.code === 0) return;
	let hint = '';
	if (port === PORT)
		hint = `\nIf port ${port} is taken by Docker's Postgres, stop it with \`docker compose stop postgres\` and retry.`;
	fail(`Postgres didn't start (log: ${LOG}):\n${(r.err || r.out).trim()}${hint}`);
}

function stop(dir) {
	if (running(dir)) pgCtl('stop', '-D', dir, '-m', 'fast', '-w');
}

const connect = (port, db) =>
	postgres({
		host: 'localhost',
		port,
		user: USER,
		password: PASSWORD,
		database: db,
		max: 1,
		onnotice: () => {}
	});

/** Docker's state: 'none' (no CLI), 'down' (CLI but no daemon) or 'up'. */
function docker() {
	if (run('docker', ['--version']).code !== 0) return 'none';
	return run('docker', ['info']).code === 0 ? 'up' : 'down';
}

/** The Corpus dev Postgres volume, if Docker has one. */
function dockerVolume() {
	const project =
		process.env.COMPOSE_PROJECT_NAME ||
		path
			.basename(ROOT)
			.toLowerCase()
			.replace(/[^a-z0-9_-]/g, '');
	const r = run('docker', [
		'volume',
		'ls',
		'-q',
		'--filter',
		`label=com.docker.compose.project=${project}`,
		'--filter',
		'label=com.docker.compose.volume=pgdata'
	]);
	return r.code === 0 ? r.out.trim().split('\n')[0] || null : null;
}

/** Restores a plain-format pg_dump file into `db`: SQL as-is, COPY blocks streamed. */
async function restore(file, db, port) {
	const sql = connect(port, db);
	try {
		const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
		let buf = '';
		let copy = null;
		for await (const line of lines) {
			if (copy) {
				if (line === '\\.') {
					copy.end();
					await once(copy, 'finish');
					copy = null;
				} else if (!copy.write(line + '\n')) await once(copy, 'drain');
				continue;
			}
			// psql meta-commands pg_dump 17.6+ adds around the dump; nothing to run.
			if (/^\\(un)?restrict /.test(line)) continue;
			if (/^COPY .* FROM stdin;$/.test(line)) {
				if (buf.trim()) await sql.unsafe(buf);
				buf = '';
				copy = await sql.unsafe(line).writable();
				continue;
			}
			buf += line + '\n';
		}
		if (copy) throw new Error(`${file} ends inside a COPY block`);
		if (buf.trim()) await sql.unsafe(buf);
	} finally {
		await sql.end();
	}
}

/** Every table's exact row count and every sequence's value, keyed by name. */
async function fingerprint(port, db) {
	const sql = connect(port, db);
	try {
		const out = {};
		const tables = await sql`
			select n.nspname as schema, c.relname as name from pg_class c
			join pg_namespace n on n.oid = c.relnamespace
			where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema')
				and n.nspname not like 'pg_toast%'`;
		for (const t of tables) {
			const [{ n }] = await sql`select count(*)::bigint as n from ${sql(t.schema)}.${sql(t.name)}`;
			out[`table ${t.schema}.${t.name}`] = String(n);
		}
		for (const s of await sql`select schemaname, sequencename, last_value from pg_sequences`)
			out[`sequence ${s.schemaname}.${s.sequencename}`] = String(s.last_value);
		for (const e of await sql`select extname, extversion from pg_extension`)
			out[`extension ${e.extname}`] = e.extversion;
		return out;
	} finally {
		await sql.end();
	}
}

const freePort = () =>
	new Promise((resolve, reject) => {
		const s = createServer().listen(0, 'localhost', () => {
			const { port } = s.address();
			s.close(() => resolve(port));
		});
		s.on('error', reject);
	});

/** Copies every database out of Docker's Postgres into a new data dir, verified, then swaps it in. */
async function copyFromDocker(volume) {
	console.log(
		`  Copying your local data out of Docker (volume ${volume}). Docker's copy stays as it is.`
	);
	const compose = (...args) => run('docker', ['compose', ...args]);
	const up = compose('up', '-d', '--wait', 'postgres');
	if (up.code !== 0) fail(`Couldn't start Docker's Postgres to copy your data:\n${up.err}`);
	const psql = (q) =>
		compose('exec', '-T', 'postgres', 'psql', '-U', USER, '-d', 'postgres', '-Atc', q);

	const clients = psql(
		"select count(*) from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid()"
	);
	if (clients.code !== 0) fail(`Couldn't query Docker's Postgres:\n${clients.err}`);
	if (Number(clients.out.trim()) > 0)
		fail(
			"Something is still connected to Docker's Postgres (is Corpus running?). Stop it and run `make dev` again,\nso nothing written during the copy is left behind."
		);

	// Every database but templates and the throwaway ones tests create.
	const list = psql(
		"select datname from pg_database where not datistemplate and datname not like 'corpus\\_test\\_%' order by datname"
	);
	if (list.code !== 0) fail(`Couldn't list Docker's databases:\n${list.err}`);
	const dbs = list.out.trim().split('\n').filter(Boolean);

	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const backups = path.join(STATE, 'backups', `docker-${stamp}`);
	await mkdir(backups, { recursive: true });
	for (const db of dbs) {
		const file = path.join(backups, `${db}.sql`);
		const child = spawn(
			'docker',
			['compose', 'exec', '-T', 'postgres', 'pg_dump', '-U', USER, '-d', db],
			{
				cwd: ROOT,
				stdio: ['ignore', 'pipe', 'inherit']
			}
		);
		const out = createWriteStream(file);
		child.stdout.pipe(out);
		const [code] = await once(child, 'close');
		if (!out.writableFinished) await once(out, 'finish');
		if (code !== 0) fail(`pg_dump of "${db}" failed (exit ${code}). Nothing was changed.`);
		console.log(`  Backed up ${db} → ${path.relative(ROOT, file)}`);
	}

	const tmp = `${DATA}-copying`;
	const port = await freePort();
	await init(tmp, port);
	start(tmp, port);
	try {
		for (const db of dbs) {
			if (db !== 'postgres') {
				const admin = connect(port, 'postgres');
				await admin.unsafe(`create database "${db.replaceAll('"', '""')}"`);
				await admin.end();
			}
			await restore(path.join(backups, `${db}.sql`), db, port);
			const [before, after] = await Promise.all([fingerprint(PORT, db), fingerprint(port, db)]);
			const diff = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
				(k) => before[k] !== after[k]
			);
			if (diff.length)
				throw new Error(
					`"${db}" doesn't match after the copy:\n${diff
						.slice(0, 20)
						.map((k) => `  ${k}: Docker ${before[k] ?? 'missing'}, copy ${after[k] ?? 'missing'}`)
						.join('\n')}`
				);
			const tables = Object.keys(before).filter((k) => k.startsWith('table ')).length;
			const rows = Object.entries(before)
				.filter(([k]) => k.startsWith('table '))
				.reduce((n, [, v]) => n + Number(v), 0);
			console.log(`  Verified ${db}: ${tables} tables, ${rows} rows, all counts match`);
		}
	} catch (e) {
		stop(tmp);
		await rm(tmp, { recursive: true, force: true });
		fail(
			`The copy failed, so Corpus is still on Docker and nothing was changed.\n${e.message}\nBackups: ${path.relative(ROOT, backups)}. Run with Docker meanwhile: CORPUS_DB=docker make dev`
		);
	}
	stop(tmp);
	// Docker's Postgres holds the same port; stop it (the container and volume stay).
	const stopped = compose('stop', 'postgres');
	if (stopped.code !== 0) fail(`Couldn't stop Docker's Postgres:\n${stopped.err}`);
	await rename(tmp, DATA);
	await writeFile(
		COPIED,
		JSON.stringify({ at: new Date().toISOString(), volume, databases: dbs, backups }, null, '\t') +
			'\n'
	);
	console.log(
		`  Done. Corpus now runs its own Postgres. Docker's volume ${volume} was left in place; delete it yourself once you're happy.`
	);
}

async function create() {
	if (!existsSync(COPIED)) {
		const state = docker();
		if (state === 'down' && !process.env.CORPUS_DB_FRESH)
			fail(
				"Docker is installed but not running, so I can't check it for your existing Corpus data.\nStart Docker once and run `make dev` again (your data gets copied over), or run\n`CORPUS_DB_FRESH=1 make dev` to start with an empty database."
			);
		const volume = state === 'up' ? dockerVolume() : null;
		if (volume) return copyFromDocker(volume);
	}
	const tmp = `${DATA}-new`;
	await init(tmp, PORT);
	await rename(tmp, DATA);
	start(DATA, PORT);
	const admin = connect(PORT, 'postgres');
	await admin.unsafe(`create database "${DB.replaceAll('"', '""')}"`);
	await admin.end();
	if (!existsSync(COPIED))
		await writeFile(COPIED, JSON.stringify({ at: new Date().toISOString(), volume: null }) + '\n');
}

const cmd = process.argv[2];
if (cmd === 'start') {
	if (!existsSync(path.join(DATA, 'PG_VERSION'))) await create();
	start(DATA, PORT);
	console.log(`  Postgres is up on localhost:${PORT} (data: ${path.relative(ROOT, DATA)})`);
} else if (cmd === 'stop') {
	stop(DATA);
} else {
	fail('Usage: node scripts/postgres.mjs start|stop');
}
