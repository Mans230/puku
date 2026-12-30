// oxlint-disable-next-line effecttsgo/node-builtin-import -- Key derivation hashes identifiers with SHA-256 and redaction encodes synchronous base64 variants.
import * as NodeCrypto from "node:crypto";
import type {
  BotConnectionCredentialSource,
  BotConnectionCredentialSummary,
  BotConnectionCredentialWrite,
} from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerSecretStore } from "../../../../apps/server/src/auth/ServerSecretStore.ts";
import { SecretResolver as CoreSecretResolver } from "../../../secret-provider-core/src/server/SecretResolver.ts";

export class BotConnectionSecretsError extends Schema.TaggedError<BotConnectionSecretsError>()(
  "BotConnectionSecretsError",
  {
    operation: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Bot connection secret operation ${this.operation} failed: ${this.reason}.`;
  }
}

const isBotConnectionSecretsError = Schema.is(BotConnectionSecretsError);

const failure = (operation: string, reason: string, cause?: unknown): BotConnectionSecretsError =>
  new BotConnectionSecretsError({
    operation,
    reason,
    ...(cause === undefined ? {} : { cause }),
  });

const invalid = (operation: string, reason: string): never => {
  throw failure(operation, reason);
};

// Domain validation helpers throw; service operations adapt them through attemptSync.
const attemptSync = <A>(
  operation: string,
  run: () => A,
): Effect.Effect<A, BotConnectionSecretsError> =>
  Effect.try({
    try: run,
    catch: (error) =>
      isBotConnectionSecretsError(error) ? error : failure(operation, "unexpected-failure", error),
  });

const MAX_CONNECTION_ID_LENGTH = 128;
const MAX_SLOT_LENGTH = 64;
const MAX_AGENT_KEY_SEGMENT_LENGTH = 24;
const KEY_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const SCOPED_ENV_SLOT_PATTERN = /^env:[A-Za-z_][A-Za-z0-9_]*$/;
const SCOPED_HEADER_SLOT_PATTERN = /^header:[A-Za-z0-9-]+$/;
const PROVIDER_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SENSITIVE_KEY_PATTERN =
  /token|secret|password|authorization|api[-_]?key|private[-_]?key|cookie/i;
const REDACTED = "[REDACTED]";

const assertConnectionId = (connectionId: unknown, operation: string): string => {
  if (
    typeof connectionId !== "string" ||
    connectionId.length === 0 ||
    connectionId.length > MAX_CONNECTION_ID_LENGTH ||
    connectionId === "." ||
    connectionId === ".." ||
    connectionId.includes("..") ||
    !KEY_SEGMENT_PATTERN.test(connectionId)
  ) {
    return invalid(operation, "invalid-connection-id");
  }
  return connectionId;
};

const isAllowedScopedSlot = (slot: string): boolean =>
  SCOPED_ENV_SLOT_PATTERN.test(slot) || SCOPED_HEADER_SLOT_PATTERN.test(slot);

const assertSlot = (slot: unknown, operation: string): string => {
  if (
    typeof slot !== "string" ||
    slot.length === 0 ||
    slot.length > MAX_SLOT_LENGTH ||
    slot === "." ||
    slot === ".." ||
    slot.includes("..") ||
    (!KEY_SEGMENT_PATTERN.test(slot) && !isAllowedScopedSlot(slot))
  ) {
    return invalid(operation, "invalid-slot");
  }
  return slot;
};

const assertRevision = (revision: unknown, operation: string): number => {
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    return invalid(operation, "invalid-revision");
  }
  return revision;
};

const assertBackendKey = (storeKey: unknown, operation: string): string => {
  if (typeof storeKey !== "string" || storeKey.length === 0 || /[/\\\0]/.test(storeKey)) {
    return invalid(operation, "invalid-store-key");
  }
  return storeKey;
};

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

export const botConnectionSecretStoreKey = (
  connectionId: string,
  slot: string,
  revision: number,
): string => {
  const operation = "botConnectionSecretStoreKey";
  const safeConnectionId = assertConnectionId(connectionId, operation);
  const safeSlot = assertSlot(slot, operation);
  const safeRevision = assertRevision(revision, operation);
  if (safeSlot.includes(":")) {
    const [prefix, rawName] = safeSlot.split(":", 2);
    const digest = sha256Hex(safeSlot).slice(0, 12);
    return `bot-connection-${safeConnectionId}-${prefix}-${rawName}-${digest}-${safeRevision}`;
  }
  return `bot-connection-${safeConnectionId}-${safeSlot}-${safeRevision}`;
};

export interface BotConnectionOAuthGrantKeyInput {
  readonly agentId: string;
  readonly connectionId: string;
  readonly issuer: string;
  readonly resource?: string | null;
}

export const botConnectionOAuthGrantKey = (input: BotConnectionOAuthGrantKeyInput): string => {
  const operation = "botConnectionOAuthGrantKey";
  const agentId = typeof input.agentId === "string" ? input.agentId : "";
  if (agentId.trim().length === 0) {
    return invalid(operation, "invalid-agent-id");
  }
  const connectionId = assertConnectionId(input.connectionId, operation);
  const issuer = typeof input.issuer === "string" ? input.issuer : "";
  if (issuer.trim().length === 0) {
    return invalid(operation, "invalid-issuer");
  }
  const resource = input.resource ?? "";
  if (typeof resource !== "string") {
    return invalid(operation, "invalid-resource");
  }
  const safeAgent =
    agentId
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .replace(/\.{2,}/g, "_")
      .slice(0, MAX_AGENT_KEY_SEGMENT_LENGTH) || "_";
  const agentHash = sha256Hex(agentId).slice(0, 8);
  const issuerHash = sha256Hex(JSON.stringify([issuer, resource]));
  return `bot-connection-oauth-${safeAgent}-${agentHash}-${connectionId}-${issuerHash}`;
};
// Versioned keys keep a failed replacement independent of the last committed grant.
export const versionedOAuthKey = (base: string, nonce: string) =>
  "bot-connection-oauth-v2-" + sha256Hex(base) + "-" + nonce;
export const matchesOAuthKey = (base: string, key: string) => {
  if (key === base) return true;
  const nonce = key.slice(-32);
  return /^[a-f0-9]{32}$/.test(nonce) && key === versionedOAuthKey(base, nonce);
};

export type SecretValueSource = string | Iterable<string>;

const secretVariants = (secrets: SecretValueSource): ReadonlyArray<string> => {
  const values = typeof secrets === "string" ? [secrets] : Array.from(secrets);
  const variants = new Set<string>();
  for (const secret of values) {
    if (typeof secret !== "string" || secret.length < 4) continue;
    const base64 = Buffer.from(secret, "utf8").toString("base64");
    const base64Unpadded = base64.replace(/=+$/u, "");
    const base64Url = Buffer.from(secret, "utf8").toString("base64url");
    const base64UrlUnpadded = base64Url.replace(/=+$/u, "");
    for (const variant of [
      secret,
      encodeURIComponent(secret),
      encodeURI(secret),
      base64,
      base64Unpadded,
      base64Url,
      base64UrlUnpadded,
      encodeURIComponent(base64),
      encodeURIComponent(base64UrlUnpadded),
    ]) {
      if (variant.length >= 4) variants.add(variant);
    }
  }
  return [...variants].sort((left, right) => right.length - left.length);
};

const redactWithVariants = (text: string, variants: ReadonlyArray<string>): string => {
  let result = text;
  for (const variant of variants) {
    if (result.includes(variant)) result = result.split(variant).join(REDACTED);
  }
  return result;
};

export const redactSecretValues = (text: string, secrets: SecretValueSource): string => {
  if (typeof text !== "string" || text.length === 0) return text;
  return redactWithVariants(text, secretVariants(secrets));
};

const redactSensitiveValue = (value: unknown): unknown => {
  if (typeof value === "string") return value.length === 0 ? value : REDACTED;
  if (value === null || typeof value !== "object") return value;
  return REDACTED;
};

const redactDeep = (value: unknown, variants: ReadonlyArray<string>): unknown => {
  if (typeof value === "string") return redactWithVariants(value, variants);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, variants));
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const entries = Object.entries(value).map(([key, entry]) => [
    key,
    SENSITIVE_KEY_PATTERN.test(key) ? redactSensitiveValue(entry) : redactDeep(entry, variants),
  ]);
  return Object.fromEntries(entries);
};

export const redactUnknownRecord = (value: unknown, secrets: SecretValueSource): unknown =>
  redactDeep(value, secretVariants(secrets));

export interface BotConnectionSecretRecord {
  readonly slot: string;
  readonly revision: number;
  readonly storeKey: string;
  readonly sourceKind: BotConnectionCredentialSource;
  readonly updatedAt: string | null;
}

export interface BotConnectionSecretRecordInput {
  readonly slot?: string | null;
  readonly revision?: number | null;
  readonly storeKey?: string | null;
  readonly store_key?: string | null;
  readonly sourceKind?: BotConnectionCredentialSource | null;
  readonly source_kind?: BotConnectionCredentialSource | null;
  readonly updatedAt?: string | null;
  readonly updated_at?: string | null;
}

export type BotConnectionSecretRecordCollection =
  | ReadonlyArray<BotConnectionSecretRecordInput>
  | ReadonlyMap<string, BotConnectionSecretRecordInput>
  | Readonly<Record<string, BotConnectionSecretRecordInput>>;

const isSourceKind = (value: unknown): value is BotConnectionCredentialSource =>
  value === "stored" || value === "reference" || value === "oauth";

const normalizeSecretRecord = (
  raw: BotConnectionSecretRecordInput | null | undefined,
  keySlot: string | undefined,
  operation: string,
): BotConnectionSecretRecord => {
  if (raw === null || typeof raw !== "object") {
    return invalid(operation, "invalid-record");
  }
  const slot = raw.slot ?? keySlot;
  if (
    typeof slot !== "string" ||
    slot.length === 0 ||
    slot.length > MAX_SLOT_LENGTH ||
    slot.trim().length === 0
  ) {
    return invalid(operation, "invalid-record");
  }
  const storeKey = raw.storeKey ?? raw.store_key;
  if (typeof storeKey !== "string" || storeKey.length === 0) {
    return invalid(operation, "invalid-record");
  }
  const sourceKind = raw.sourceKind ?? raw.source_kind;
  if (!isSourceKind(sourceKind)) {
    return invalid(operation, "invalid-record");
  }
  const revision = raw.revision ?? 1;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    return invalid(operation, "invalid-record");
  }
  const updatedAt = raw.updatedAt ?? raw.updated_at ?? null;
  if (updatedAt !== null && typeof updatedAt !== "string") {
    return invalid(operation, "invalid-record");
  }
  return { slot, revision, storeKey, sourceKind, updatedAt };
};

const isMapCollection = (
  records: BotConnectionSecretRecordCollection,
): records is ReadonlyMap<string, BotConnectionSecretRecordInput> => records instanceof Map;

const collectRecordEntries = (
  records: BotConnectionSecretRecordCollection | undefined,
): ReadonlyArray<readonly [string | undefined, BotConnectionSecretRecordInput]> => {
  if (records === undefined) return [];
  if (Array.isArray(records)) {
    return records.map((record) => [undefined, record] as const);
  }
  if (isMapCollection(records)) {
    return [...records.entries()].map(([key, record]) => [key, record] as const);
  }
  return Object.entries(records).map(([key, record]) => [key, record] as const);
};

const latestRecordsBySlot = (
  records: BotConnectionSecretRecordCollection | undefined,
  operation: string,
): Map<string, BotConnectionSecretRecord> => {
  const latest = new Map<string, BotConnectionSecretRecord>();
  for (const [keySlot, raw] of collectRecordEntries(records)) {
    const record = normalizeSecretRecord(raw, keySlot, operation);
    const current = latest.get(record.slot);
    if (current === undefined || record.revision >= current.revision) {
      latest.set(record.slot, record);
    }
  }
  return latest;
};

export const summarizeCredentialSlots = (
  expectedSlots: ReadonlyArray<string | { readonly slot: string }>,
  records: BotConnectionSecretRecordCollection = [],
): ReadonlyArray<BotConnectionCredentialSummary> => {
  const latest = latestRecordsBySlot(records, "summarizeCredentialSlots");
  const seen = new Set<string>();
  const summaries: Array<BotConnectionCredentialSummary> = [];
  for (const expected of expectedSlots) {
    const slot = typeof expected === "string" ? expected : expected.slot;
    if (typeof slot !== "string" || slot.length === 0 || seen.has(slot)) continue;
    seen.add(slot);
    const record = latest.get(slot);
    summaries.push({
      slot,
      configured: record !== undefined,
      source: record?.sourceKind ?? null,
      updatedAt: record?.updatedAt ?? null,
    });
  }
  return summaries;
};

export class BotSecretBackend extends Context.Service<
  BotSecretBackend,
  {
    readonly get: (key: string) => Effect.Effect<string | null, BotConnectionSecretsError>;
    readonly set: (key: string, value: string) => Effect.Effect<void, BotConnectionSecretsError>;
    readonly remove: (key: string) => Effect.Effect<void, BotConnectionSecretsError>;
    readonly resolveReference: (
      reference: string,
    ) => Effect.Effect<string | null, BotConnectionSecretsError>;
  }
>()("@t3tools/tasks-server/botConnections/BotConnectionSecrets/BotSecretBackend") {}

type CoreSecretReference = Parameters<CoreSecretResolver["Service"]["read"]>[0][number];

const encodeSecret = (value: string): Uint8Array => new TextEncoder().encode(value);
const decodeSecret = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const parseSecretReference = (reference: unknown, operation: string): CoreSecretReference => {
  if (typeof reference !== "string") return invalid(operation, "invalid-reference");
  const separator = reference.indexOf(":");
  if (separator <= 0) return invalid(operation, "invalid-reference");
  const provider = reference.slice(0, separator);
  const path = reference.slice(separator + 1).trim();
  if (
    provider.length > 64 ||
    !PROVIDER_SLUG_PATTERN.test(provider) ||
    path.length === 0 ||
    path.length > 1024 ||
    /[\r\n]/.test(path)
  ) {
    return invalid(operation, "invalid-reference");
  }
  return {
    provider: provider as CoreSecretReference["provider"],
    reference: path,
  };
};

export const BotSecretBackendFromServerLive = Layer.effect(
  BotSecretBackend,
  Effect.gen(function* () {
    const store = yield* ServerSecretStore;
    const resolver = yield* CoreSecretResolver;

    const get = Effect.fn("BotSecretBackend.get")(function* (key: string) {
      const operation = "BotSecretBackend.get";
      const safeKey = yield* attemptSync(operation, () => assertBackendKey(key, operation));
      const stored = yield* store.get(safeKey).pipe(
        Effect.mapError(
          (cause) =>
            new BotConnectionSecretsError({
              operation,
              reason: "secret-store-read-failed",
              cause,
            }),
        ),
      );
      return Option.isNone(stored) ? null : decodeSecret(stored.value);
    });

    const set = Effect.fn("BotSecretBackend.set")(function* (key: string, value: string) {
      const operation = "BotSecretBackend.set";
      const safeKey = yield* attemptSync(operation, () => assertBackendKey(key, operation));
      if (typeof value !== "string") {
        return yield* failure(operation, "invalid-secret-value");
      }
      yield* store.set(safeKey, encodeSecret(value)).pipe(
        Effect.mapError(
          (cause) =>
            new BotConnectionSecretsError({
              operation,
              reason: "secret-store-write-failed",
              cause,
            }),
        ),
      );
    });

    const remove = Effect.fn("BotSecretBackend.remove")(function* (key: string) {
      const operation = "BotSecretBackend.remove";
      const safeKey = yield* attemptSync(operation, () => assertBackendKey(key, operation));
      yield* store.remove(safeKey).pipe(
        Effect.mapError(
          (cause) =>
            new BotConnectionSecretsError({
              operation,
              reason: "secret-store-remove-failed",
              cause,
            }),
        ),
      );
    });

    const resolveReference = Effect.fn("BotSecretBackend.resolveReference")(function* (
      reference: string,
    ) {
      const operation = "BotSecretBackend.resolveReference";
      const parsed = yield* attemptSync(operation, () =>
        parseSecretReference(reference, operation),
      );
      const values = yield* resolver.read([parsed]);
      const value = values[0];
      return value === undefined || value.trim() === "" ? null : value;
    });

    return BotSecretBackend.of({ get, set, remove, resolveReference });
  }),
);

export interface StageBotConnectionCredentialsInput {
  readonly connectionId: string;
  readonly nextRevision: number;
  readonly writes: ReadonlyArray<BotConnectionCredentialWrite>;
  readonly existing?: BotConnectionSecretRecordCollection;
}

export interface StagedBotConnectionCredentials {
  readonly staged: ReadonlyArray<BotConnectionSecretRecord>;
  readonly obsoleteStoreKeys: ReadonlyArray<string>;
  readonly stagedStoreKeys: ReadonlyArray<string>;
}

export class BotConnectionSecrets extends Context.Service<
  BotConnectionSecrets,
  {
    readonly stageCredentials: (
      input: StageBotConnectionCredentialsInput,
    ) => Effect.Effect<StagedBotConnectionCredentials, BotConnectionSecretsError>;
    readonly rollbackStaged: (stagedStoreKeys: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly resolveSlot: (
      record: BotConnectionSecretRecordInput,
    ) => Effect.Effect<string | null, BotConnectionSecretsError>;
    readonly resolveAll: (
      records: BotConnectionSecretRecordCollection,
    ) => Effect.Effect<Record<string, string>, BotConnectionSecretsError>;
    readonly deleteStoreKey: (storeKey: string) => Effect.Effect<void, BotConnectionSecretsError>;
  }
>()("@t3tools/tasks-server/botConnections/BotConnectionSecrets") {}

type PreparedCredentialWrite =
  | { readonly tag: "keep"; readonly slot: string }
  | {
      readonly tag: "replace";
      readonly slot: string;
      readonly value: string;
      readonly storeKey: string;
    }
  | { readonly tag: "reference"; readonly slot: string; readonly reference: string }
  | { readonly tag: "clear"; readonly slot: string };

const prepareCredentialWrites = (
  connectionId: string,
  nextRevision: number,
  writes: unknown,
): ReadonlyArray<PreparedCredentialWrite> => {
  const operation = "stageCredentials";
  if (!Array.isArray(writes)) {
    return invalid(operation, "invalid-writes");
  }
  const seenSlots = new Set<string>();
  const prepared: Array<PreparedCredentialWrite> = [];
  for (const candidate of writes as ReadonlyArray<unknown>) {
    if (candidate === null || typeof candidate !== "object") {
      return invalid(operation, "invalid-credential-write");
    }
    const write = candidate as { readonly [key: string]: unknown };
    const slot = assertSlot(write["slot"], operation);
    if (seenSlots.has(slot)) {
      return invalid(operation, "duplicate-slot");
    }
    seenSlots.add(slot);
    switch (write["_tag"]) {
      case "keep":
        prepared.push({ tag: "keep", slot });
        break;
      case "replace": {
        const value = write["value"];
        if (typeof value !== "string" || value.length === 0) {
          return invalid(operation, "invalid-credential-value");
        }
        prepared.push({
          tag: "replace",
          slot,
          value,
          storeKey: botConnectionSecretStoreKey(connectionId, slot, nextRevision),
        });
        break;
      }
      case "reference": {
        const reference = write["reference"];
        if (typeof reference !== "string") {
          return invalid(operation, "invalid-reference");
        }
        const trimmed = reference.trim();
        if (trimmed.length === 0 || /[\r\n\0]/.test(trimmed)) {
          return invalid(operation, "invalid-reference");
        }
        prepared.push({ tag: "reference", slot, reference: trimmed });
        break;
      }
      case "clear":
        prepared.push({ tag: "clear", slot });
        break;
      default:
        return invalid(operation, "invalid-credential-write");
    }
  }
  return prepared;
};

const make = Effect.gen(function* () {
  const backend = yield* BotSecretBackend;

  const rollbackStaged = Effect.fn("BotConnectionSecrets.rollbackStaged")(function* (
    stagedStoreKeys: ReadonlyArray<string>,
  ) {
    for (const storeKey of stagedStoreKeys) {
      yield* backend.remove(storeKey).pipe(Effect.ignoreCause);
    }
  });

  const stageCredentials = Effect.fn("BotConnectionSecrets.stageCredentials")(function* (
    input: StageBotConnectionCredentialsInput,
  ) {
    const operation = "stageCredentials";
    const writtenStoreKeys: Array<string> = [];

    const program = Effect.gen(function* () {
      const connectionId = yield* attemptSync(operation, () =>
        assertConnectionId(input.connectionId, operation),
      );
      const nextRevision = yield* attemptSync(operation, () =>
        assertRevision(input.nextRevision, operation),
      );
      const writes = yield* attemptSync(operation, () =>
        prepareCredentialWrites(connectionId, nextRevision, input.writes),
      );
      const existingBySlot = yield* attemptSync(operation, () =>
        latestRecordsBySlot(input.existing, operation),
      );
      const now = DateTime.formatIso(yield* DateTime.now);

      const staged: Array<BotConnectionSecretRecord> = [];
      const obsoleteStoreKeys = new Set<string>();
      const keptStoreKeys = new Set<string>();
      const mentionedSlots = new Set<string>();

      const markObsolete = (
        old: BotConnectionSecretRecord | undefined,
        replacementStoreKey?: string,
      ) => {
        if (old === undefined) return;
        if (old.sourceKind !== "stored" && old.sourceKind !== "oauth") return;
        if (replacementStoreKey !== undefined && old.storeKey === replacementStoreKey) return;
        obsoleteStoreKeys.add(old.storeKey);
      };

      for (const write of writes) {
        mentionedSlots.add(write.slot);
        const old = existingBySlot.get(write.slot);
        switch (write.tag) {
          case "keep":
            if (old !== undefined) {
              keptStoreKeys.add(old.storeKey);
              staged.push({ ...old, revision: nextRevision });
            }
            break;
          case "replace":
            yield* backend.set(write.storeKey, write.value);
            writtenStoreKeys.push(write.storeKey);
            markObsolete(old, write.storeKey);
            staged.push({
              slot: write.slot,
              revision: nextRevision,
              storeKey: write.storeKey,
              sourceKind: "stored",
              updatedAt: now,
            });
            break;
          case "reference":
            markObsolete(old, write.reference);
            staged.push({
              slot: write.slot,
              revision: nextRevision,
              storeKey: write.reference,
              sourceKind: "reference",
              updatedAt: now,
            });
            break;
          case "clear":
            markObsolete(old);
            break;
        }
      }

      for (const [slot, old] of existingBySlot) {
        if (mentionedSlots.has(slot)) continue;
        keptStoreKeys.add(old.storeKey);
        staged.push({ ...old, revision: nextRevision });
      }

      return {
        staged,
        obsoleteStoreKeys: [...obsoleteStoreKeys].filter((key) => !keptStoreKeys.has(key)),
        stagedStoreKeys: [...writtenStoreKeys],
      };
    });

    return yield* program.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* rollbackStaged(writtenStoreKeys);
          return yield* error;
        }),
      ),
    );
  });

  const resolveSlot = Effect.fn("BotConnectionSecrets.resolveSlot")(function* (
    record: BotConnectionSecretRecordInput,
  ) {
    const operation = "resolveSlot";
    const normalized = yield* attemptSync(operation, () =>
      normalizeSecretRecord(record, undefined, operation),
    );
    if (normalized.sourceKind === "reference") {
      return yield* backend.resolveReference(normalized.storeKey);
    }
    const storeKey = yield* attemptSync(operation, () =>
      assertBackendKey(normalized.storeKey, operation),
    );
    return yield* backend.get(storeKey);
  });

  const resolveAll = Effect.fn("BotConnectionSecrets.resolveAll")(function* (
    records: BotConnectionSecretRecordCollection,
  ) {
    const operation = "resolveAll";
    const latest = yield* attemptSync(operation, () => latestRecordsBySlot(records, operation));
    const resolved: Array<readonly [string, string]> = [];
    for (const record of latest.values()) {
      const value = yield* resolveSlot(record);
      if (value !== null) resolved.push([record.slot, value]);
    }
    return Object.fromEntries(resolved);
  });

  const deleteStoreKey = Effect.fn("BotConnectionSecrets.deleteStoreKey")(function* (
    storeKey: string,
  ) {
    const safeKey = yield* attemptSync("deleteStoreKey", () =>
      assertBackendKey(storeKey, "deleteStoreKey"),
    );
    yield* backend.remove(safeKey);
  });

  return BotConnectionSecrets.of({
    stageCredentials,
    rollbackStaged,
    resolveSlot,
    resolveAll,
    deleteStoreKey,
  });
});

export const layer = Layer.effect(BotConnectionSecrets, make);
