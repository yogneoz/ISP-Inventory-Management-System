/**
 * The acting user behind the serial movements of the current request.
 *
 * Every movement appends a history entry to the register row. The entry now
 * records WHO made the movement (`by`), so the register's drill-down can say
 * "Action By: …" for a sale, a custody move, a damage write-off and a stock
 * operation. Threading an actor through every service signature would have
 * touched a dozen call chains, so the request carries it instead: `app.ts` runs
 * each API request inside `runWithSerialActor`, and the entry builders read it.
 *
 * Outside a request (a migration, a script, a unit test) there is no actor, the
 * entry carries none, and the register shows no Action By line. It never guesses
 * a name.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<string | undefined>();

/** Runs `fn` with `actor` as the person its serial movements are attributed to. */
export function runWithSerialActor<T>(actor: string | undefined, fn: () => T): T {
  return storage.run(actor, fn);
}

/** The acting user of the current request, in the form the register prints. */
export function serialActor(): string | undefined {
  const value = storage.getStore();
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || undefined;
}

/** The one place that turns a signed-in principal into an actor label. */
export function serialActorOf(user: any): string | undefined {
  const name = String(user?.name ?? '').trim();
  const email = String(user?.email ?? '').trim();
  return name || email || undefined;
}
