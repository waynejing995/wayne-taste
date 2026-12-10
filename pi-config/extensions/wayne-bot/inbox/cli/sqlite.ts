/**
 * The SQLite driver under the inbox store: node:sqlite where the runtime has it (node 22.13+, omp's Bun), else
 * bun:sqlite (the MCP server's system Bun). Only the calls db.ts makes are wrapped, so the two drivers stay
 * interchangeable. The driver loads on the first open, never at import, so importing the inbox resolves no SQLite module.
 */
import { createRequire } from "node:module";

export type SqlValue = string | number | null;

export interface SqliteStatement {
	run(...params: SqlValue[]): { changes: number; lastInsertRowid: number };
	get(...params: SqlValue[]): Record<string, SqlValue> | undefined;
	all(...params: SqlValue[]): Record<string, SqlValue>[];
}

export interface SqliteDb {
	exec(sql: string): void;
	prepare(sql: string): SqliteStatement;
	close(): void;
}

interface RawStatement {
	run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
	get(...params: SqlValue[]): Record<string, SqlValue> | null | undefined;
	all(...params: SqlValue[]): Record<string, SqlValue>[];
}

interface RawDb {
	exec(sql: string): unknown;
	prepare(sql: string): RawStatement;
	close(): void;
}

type RawDbConstructor = new (file: string, opts?: Record<string, boolean>) => RawDb;

/** The two drivers spell the read-only flag differently: node `readOnly`, bun `readonly`. */
interface Driver {
	ctor: RawDbConstructor;
	readOnlyKey: "readOnly" | "readonly";
}

let driver: Driver | undefined;

function loadDriver(): Driver {
	if (driver) return driver;
	const fromNode = process.getBuiltinModule?.("node:sqlite")?.DatabaseSync;
	if (fromNode) {
		driver = { ctor: fromNode as RawDbConstructor, readOnlyKey: "readOnly" };
		return driver;
	}
	try {
		const ctor = createRequire(import.meta.url)("bun:sqlite").Database as RawDbConstructor;
		driver = { ctor, readOnlyKey: "readonly" };
	} catch {
		throw new Error("no SQLite driver: need node:sqlite (node >= 22.13) or bun:sqlite");
	}
	return driver;
}

function wrapStatement(st: RawStatement): SqliteStatement {
	return {
		run: (...params) => {
			const r = st.run(...params);
			return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
		},
		// bun:sqlite returns null for no row, node:sqlite undefined; callers see undefined for both.
		get: (...params) => st.get(...params) ?? undefined,
		all: (...params) => st.all(...params),
	};
}

/** Open (creating) the SQLite file on the runtime's driver. `readOnly` opens a connection that cannot write, so closing it never checkpoints the WAL. Throws when neither driver loads. */
export function openSqlite(file: string, opts: { readOnly?: boolean } = {}): SqliteDb {
	const { ctor: Database, readOnlyKey } = loadDriver();
	const db = opts.readOnly ? new Database(file, { [readOnlyKey]: true }) : new Database(file);
	return {
		exec: (sql) => {
			db.exec(sql);
		},
		prepare: (sql) => wrapStatement(db.prepare(sql)),
		close: () => db.close(),
	};
}
