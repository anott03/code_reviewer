import { Effect, ParseResult, Schema } from "effect";
import { BoundaryParseError } from "./errors.js";

export const decode = <A, I>(boundary: string, schema: Schema.Schema<A, I>, input: I) =>
  Schema.decodeUnknown(schema, { errors: "all" })(input).pipe(
    Effect.mapError(
      (cause) =>
        new BoundaryParseError({
          boundary,
          message: ParseResult.TreeFormatter.formatErrorSync(cause),
          cause,
        }),
    ),
  );
