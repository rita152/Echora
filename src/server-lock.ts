import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

/** A separate SQLite transaction holds an OS lock for the server's lifetime.
 * The OS releases it on process death, so recovery never waits for a lease. */
export function acquireServerLock(dataDir: string): () => void {
  const lock = new DatabaseSync(join(dataDir, 'server.lock.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
  } catch (cause) {
    lock.close();
    if ((cause as { errcode?: number }).errcode === 5) {
      throw Object.assign(new Error('Data directory lock is already held by another server', { cause }), { code: 'ELOCKED' });
    }
    throw cause;
  }
  return () => lock.close();
}
