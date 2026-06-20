import { Effect } from 'effect';

export function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export function trySync<A>(try_: () => A): Effect.Effect<A, Error> {
  return Effect.try({
    try: try_,
    catch: toError,
  });
}

export function tryPromise<A>(try_: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({
    try: try_,
    catch: toError,
  });
}
