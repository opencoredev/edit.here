/**
 * Reference copy of the stored-record decoders from apps/web/src/lib/workspace-store.ts and
 * star-prompt.ts as they were when they used Effect Schema. stored-records-parity.test.ts checks
 * that the current decoders return the same results.
 */
import { Schema } from "effect";

const MetaSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  size: Schema.Finite,
  kind: Schema.Literals(["image", "video"]),
});

const HeaderSchema = Schema.Struct({
  id: Schema.String,
  meta: MetaSchema,
  fileName: Schema.String,
  fileType: Schema.String,
  state: Schema.Unknown,
  extraFileIds: Schema.Array(Schema.String),
  fileToken: Schema.String,
  extraTokens: Schema.Record(Schema.String, Schema.String),
  thumbnail: Schema.NullOr(Schema.String),
  updatedAt: Schema.Finite,
  writeId: Schema.optional(Schema.String),
});

const LegacyHeaderSchema = Schema.Struct({
  id: Schema.String,
  meta: MetaSchema,
  fileName: Schema.String,
  fileType: Schema.String,
  state: Schema.Unknown,
  extraFileIds: Schema.Array(Schema.String),
  blobTokens: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  updatedAt: Schema.Finite,
});

const ExtraSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.String,
  blob: Schema.instanceOf(Blob),
});

const VisitStateSchema = Schema.Struct({
  visits: Schema.Finite,
  dismissed: Schema.Boolean,
});

export const decodeHeader = Schema.decodeUnknownOption(HeaderSchema);
export const decodeLegacyHeader = Schema.decodeUnknownOption(LegacyHeaderSchema);
export const decodeExtra = Schema.decodeUnknownOption(ExtraSchema);
export const decodeVisitState = Schema.decodeUnknownOption(VisitStateSchema);
