/** One row to change: the key that identifies it and the new values. */
export interface RowUpdate {
  /** a new row: `changes` holds its values and `key` is empty */
  insert?: boolean;
  key: Record<string, unknown>;
  changes: Record<string, unknown>;
}

/** What a table allows when it is opened in the grid. */
export type EditInfo =
  | {
      /** columns that identify a row */
      keys: string[];
      /** when set, only these columns can be edited */
      columns?: string[];
      /** columns that must stay read-only because their value cannot be read back exactly */
      locked?: string[];
    }
  | { reason: string };

/** A batch stopped. `saved` lists the item indexes that were already written and stay written. */
export class BatchError extends Error {
  constructor(message: string, public readonly saved: number[], public readonly unknown = false) {
    super(message);
  }
}

/** A step took longer than allowed. */
export class DeadlineError extends Error {}

/** Reject after `ms` if `p` has not finished. The work behind `p` is not stopped; the caller must close its connection. */
export function withDeadline<T>(ms: number, p: Promise<T>, what = 'The database'): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new DeadlineError(`${what} did not answer within ${Math.round(ms / 1000)} seconds.`)), ms);
  });
  p.catch(() => undefined); // a late failure of p is not reported twice
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const wrong = (i: number, n: number) =>
  `Row ${i + 1}: expected to match exactly 1 row but ${n} matched. It may have been changed or deleted by someone else.`;

/** True when the server itself answered with an error. Anything else (timeout, lost connection) leaves the result unknown. */
export function refused(e: unknown): boolean {
  const x = e as { severity?: string; code?: string; sqlState?: string; fatal?: boolean; number?: number; message?: string; originalError?: { number?: number } };
  if (x.severity) return !/^(08|57P)/.test(x.code ?? ''); // PostgreSQL
  if (x.sqlState) return !x.fatal; // MySQL
  if (typeof (x.number ?? x.originalError?.number) === 'number') return true; // SQL Server
  return /^ORA-(?!03113|03114|03135)/.test(x.message ?? '');
}

/** Everything or nothing: any failure, or a row that does not match exactly once, rolls the whole batch back. */
export async function transact<T = RowUpdate>(
  items: T[],
  tx: { begin(): Promise<void>; run(item: T): Promise<number>; commit(): Promise<void>; rollback(): Promise<void> },
  limits = { runMs: 20000, commitMs: 15000 },
) {
  await withDeadline(limits.runMs, tx.begin(), 'The database').catch((e) => {
    throw new BatchError((e as Error).message, []);
  });
  let committing = false;
  try {
    for (let i = 0; i < items.length; i++) {
      const n = await withDeadline(limits.runMs, tx.run(items[i]), 'The database');
      if (n !== 1) throw new Error(wrong(i, n));
    }
    committing = true;
    await withDeadline(limits.commitMs, tx.commit(), 'The database');
  } catch (e) {
    if (committing && !refused(e)) {
      // the commit may or may not have reached the server: never say that nothing was saved
      throw new BatchError((e instanceof DeadlineError ? 'The save did not finish in time' : 'The connection was lost while saving') + ', so it is not known whether it was stored. Check the data before trying again.', [], true);
    }
    await withDeadline(5000, tx.rollback()).catch(() => undefined);
    const lock = e instanceof DeadlineError || /lock (wait )?timeout|ORA-00054|ORA-30006|deadlock|lock request time out|55P03|canceling statement due to lock/i.test((e as Error).message);
    throw new BatchError(
      lock
        ? `${(e as Error).message} Another session is holding a lock on this row or table (it may be a transaction you left open in another query window). Commit or roll it back, then try again.`
        : (e as Error).message,
      [],
    );
  }
}

/** For stores with no transaction across documents or keys: stops at the first problem and reports what was written. */
export async function sequential(items: RowUpdate[], run: (item: RowUpdate) => Promise<number>, mismatch: (i: number, n: number) => string = wrong) {
  const saved: number[] = [];
  for (let i = 0; i < items.length; i++) {
    try {
      const n = await run(items[i]);
      if (n !== 1) throw new Error(mismatch(i, n));
      saved.push(i);
    } catch (e) {
      throw new BatchError((e as Error).message, saved);
    }
  }
}
