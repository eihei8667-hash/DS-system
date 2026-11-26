import { operationError } from './errors.mjs';

export const minimumNode = '24.15.0';

export async function checkRuntime() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 15)) throw operationError('NODE_VERSION_UNSUPPORTED');
  let db;
  try {
    const { DatabaseSync, backup } = await import('node:sqlite');
    if (typeof DatabaseSync !== 'function' || typeof backup !== 'function') {
      throw operationError('SQLITE_FUNCTION_UNAVAILABLE');
    }
    db = new DatabaseSync(':memory:');
    db.exec("CREATE TABLE probe(value INTEGER) STRICT; CREATE VIRTUAL TABLE words USING fts5(value); INSERT INTO words VALUES ('probe');");
    const found = db.prepare("SELECT count(*) AS n FROM words WHERE words MATCH 'probe'").get().n;
    const rawNumber = JSON.parse('9007199254740993', (_key, _value, context) => context?.source);
    if (found !== 1 || rawNumber !== '9007199254740993') throw operationError('SQLITE_FEATURE_UNAVAILABLE');
    return { node: process.versions.node, minimumNode, sqlite: db.prepare('SELECT sqlite_version() AS version').get().version,
      strictTables: true, fts5: true, backup: true };
  } catch (error) {
    if (error.code?.startsWith('SQLITE_')) throw error;
    throw operationError('SQLITE_UNAVAILABLE');
  } finally {
    db?.close();
  }
}
