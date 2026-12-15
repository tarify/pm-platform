/**
 * Strict HTTP request validation.
 *
 * HTTP API requires a hand-written schema instead of a permissive JSON pass:
 * - JSON is parsed without accepting duplicate keys, dangerous prototype keys
 *   (`__proto__`, `constructor`, `prototype`,...) or non-finite numbers;
 * - every endpoint rejects unknown fields, including identity-forgery fields
 *   such as actor/role/tenantId/allowed/onBehalfOf/requestHash;
 * - server-generated values (createdAt/updatedAt/closedAt/eventId/audit) are not
 *   part of any accepted body.
 *
 * Validation is transport only: it checks JSON shape and primitive types, then
 * lets Core report semantic codes such as INVALID_CHOICE/INVALID_TEXT.
 */
import { ENTITY_LIST_VIEWS, ENTITY_TYPES } from "@pm-platform/storage";
import type {
  EntityListView,
  EntityType,
  EntityVersionRef,
} from "@pm-platform/storage";
import { MEMBERSHIP_ROLES } from "@pm-platform/core";
import type {
  AcceptanceCriterion,
  MembershipRole,
  ReleaseBriefExclusion,
} from "@pm-platform/core";
import { invalidJson, invalidRequest } from "./errors.js";
import type {
  BlockItemCommand,
  BootstrapProjectCommand,
  BriefExpectationInput,
  CaptureBriefCommand,
  CreateItemCommand,
  CreateMilestoneCommand,
  ItemCompletionInput,
  AppendBriefEntryCommand,
  LinkBriefCommand,
  PrepareReleaseCommand,
  RecordDecisionCommand,
  SupersedeDecisionCommand,
  TransitionBriefCommand,
  TransitionItemCommand,
  UpdateBriefCommand,
  UpdateItemCommand,
  UpdateMilestoneCommand,
  UpdateProjectCommand,
  CancelMilestoneCommand,
} from "./application.js";
import type {
  ChangeMembershipRoleCommand,
  GrantMembershipCommand,
  RevokeMembershipCommand,
} from "./membership.js";

const MAX_JSON_DEPTH = 64;

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
]);

const SAFE_FIELD_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;

class JsonSyntaxError extends Error {}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Small recursive-descent JSON parser. `JSON.parse` is not sufficient because
 * it silently keeps the last duplicate key and accepts `__proto__`; HTTP API
 * requires both to be rejected with a structured 400.
 */
class StrictJsonParser {
  readonly #text: string;
  #index = 0;

  constructor(text: string) {
    this.#text = text;
  }

  parse(): unknown {
    this.#skipWhitespace();
    const value = this.#parseValue(0);
    this.#skipWhitespace();
    if (this.#index !== this.#text.length) {
      throw new JsonSyntaxError("Unexpected trailing content.");
    }
    return value;
  }

  #peek(): string | undefined {
    return this.#text[this.#index];
  }

  #skipWhitespace(): void {
    for (;;) {
      const character = this.#peek();
      if (
        character === " " ||
        character === "\t" ||
        character === "\n" ||
        character === "\r"
      ) {
        this.#index += 1;
        continue;
      }
      return;
    }
  }

  #parseValue(depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) {
      throw new JsonSyntaxError("Maximum nesting depth exceeded.");
    }
    const character = this.#peek();
    if (character === undefined) {
      throw new JsonSyntaxError("Unexpected end of input.");
    }
    if (character === "{") {
      return this.#parseObject(depth);
    }
    if (character === "[") {
      return this.#parseArray(depth);
    }
    if (character === '"') {
      return this.#parseString();
    }
    if (character === "t") {
      return this.#parseKeyword("true", true);
    }
    if (character === "f") {
      return this.#parseKeyword("false", false);
    }
    if (character === "n") {
      return this.#parseKeyword("null", null);
    }
    if (character === "-" || (character >= "0" && character <= "9")) {
      return this.#parseNumber();
    }
    throw new JsonSyntaxError("Unexpected token.");
  }

  #parseKeyword(keyword: string, value: unknown): unknown {
    if (this.#text.slice(this.#index, this.#index + keyword.length) !== keyword) {
      throw new JsonSyntaxError("Unexpected token.");
    }
    this.#index += keyword.length;
    return value;
  }

  #parseObject(depth: number): JsonRecord {
    this.#index += 1; // {
    const result: JsonRecord = Object.create(null) as JsonRecord;
    this.#skipWhitespace();
    if (this.#peek() === "}") {
      this.#index += 1;
      return result;
    }
    for (;;) {
      this.#skipWhitespace();
      if (this.#peek() !== '"') {
        throw new JsonSyntaxError("Object keys must be strings.");
      }
      const key = this.#parseString();
      if (UNSAFE_OBJECT_KEYS.has(key)) {
        throw new JsonSyntaxError("Unsafe object key.");
      }
      if (Object.prototype.hasOwnProperty.call(result, key)) {
        throw new JsonSyntaxError("Duplicate object key.");
      }
      this.#skipWhitespace();
      if (this.#peek() !== ":") {
        throw new JsonSyntaxError("Expected ':'.");
      }
      this.#index += 1;
      this.#skipWhitespace();
      result[key] = this.#parseValue(depth + 1);
      this.#skipWhitespace();
      const character = this.#peek();
      if (character === ",") {
        this.#index += 1;
        continue;
      }
      if (character === "}") {
        this.#index += 1;
        return result;
      }
      throw new JsonSyntaxError("Expected ',' or '}'.");
    }
  }

  #parseArray(depth: number): unknown[] {
    this.#index += 1; // [
    const result: unknown[] = [];
    this.#skipWhitespace();
    if (this.#peek() === "]") {
      this.#index += 1;
      return result;
    }
    for (;;) {
      this.#skipWhitespace();
      result.push(this.#parseValue(depth + 1));
      this.#skipWhitespace();
      const character = this.#peek();
      if (character === ",") {
        this.#index += 1;
        continue;
      }
      if (character === "]") {
        this.#index += 1;
        return result;
      }
      throw new JsonSyntaxError("Expected ',' or ']'.");
    }
  }

  #parseString(): string {
    this.#index += 1; // opening quote
    let output = "";
    for (;;) {
      const character = this.#peek();
      if (character === undefined) {
        throw new JsonSyntaxError("Unterminated string.");
      }
      if (character === '"') {
        this.#index += 1;
        return output;
      }
      if (character === "\\") {
        this.#index += 1;
        output += this.#parseEscape();
        continue;
      }
      const code = character.charCodeAt(0);
      if (code < 0x20) {
        throw new JsonSyntaxError("Unescaped control character.");
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        // A raw non-BMP character arrives as a UTF-16 surrogate pair. Accept
        // the valid pair, reject isolated surrogates.
        const low = this.#text[this.#index + 1];
        const lowCode = low === undefined ? 0 : low.charCodeAt(0);
        if (lowCode < 0xdc00 || lowCode > 0xdfff) {
          throw new JsonSyntaxError("Isolated UTF-16 surrogate.");
        }
        output += character;
        output += low;
        this.#index += 2;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        throw new JsonSyntaxError("Isolated UTF-16 surrogate.");
      }
      output += character;
      this.#index += 1;
    }
  }

  #parseEscape(): string {
    const escape = this.#peek();
    if (escape === undefined) {
      throw new JsonSyntaxError("Unterminated escape.");
    }
    this.#index += 1;
    switch (escape) {
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "/":
        return "/";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "u": {
        const hex = this.#text.slice(this.#index, this.#index + 4);
        if (!/^[0-9a-fA-F]{4}$/u.test(hex)) {
          throw new JsonSyntaxError("Invalid unicode escape.");
        }
        this.#index += 4;
        const code = Number.parseInt(hex, 16);
        if (code === 0) {
          throw new JsonSyntaxError("NUL is not allowed in JSON strings.");
        }
        if (code >= 0xd800 && code <= 0xdbff) {
          // Escaped non-BMP characters must be a complete high/low pair.
          if (
            this.#text[this.#index] !== "\\" ||
            this.#text[this.#index + 1] !== "u"
          ) {
            throw new JsonSyntaxError("Isolated UTF-16 surrogate.");
          }
          const lowHex = this.#text.slice(this.#index + 2, this.#index + 6);
          if (!/^[0-9a-fA-F]{4}$/u.test(lowHex)) {
            throw new JsonSyntaxError("Isolated UTF-16 surrogate.");
          }
          const low = Number.parseInt(lowHex, 16);
          if (low < 0xdc00 || low > 0xdfff) {
            throw new JsonSyntaxError("Isolated UTF-16 surrogate.");
          }
          this.#index += 6;
          return String.fromCharCode(code, low);
        }
        if (code >= 0xdc00 && code <= 0xdfff) {
          throw new JsonSyntaxError("Isolated UTF-16 surrogate.");
        }
        return String.fromCharCode(code);
      }
      default:
        throw new JsonSyntaxError("Invalid escape sequence.");
    }
  }

  #parseNumber(): number {
    const start = this.#index;
    if (this.#peek() === "-") {
      this.#index += 1;
    }
    const first = this.#peek();
    if (first === "0") {
      this.#index += 1;
    } else if (first !== undefined && first >= "1" && first <= "9") {
      this.#index += 1;
      while (this.#isDigit(this.#peek())) {
        this.#index += 1;
      }
    } else {
      throw new JsonSyntaxError("Invalid number.");
    }
    if (this.#peek() === ".") {
      this.#index += 1;
      if (!this.#isDigit(this.#peek())) {
        throw new JsonSyntaxError("Invalid fraction.");
      }
      while (this.#isDigit(this.#peek())) {
        this.#index += 1;
      }
    }
    const exponent = this.#peek();
    if (exponent === "e" || exponent === "E") {
      this.#index += 1;
      const sign = this.#peek();
      if (sign === "+" || sign === "-") {
        this.#index += 1;
      }
      if (!this.#isDigit(this.#peek())) {
        throw new JsonSyntaxError("Invalid exponent.");
      }
      while (this.#isDigit(this.#peek())) {
        this.#index += 1;
      }
    }
    const value = Number(this.#text.slice(start, this.#index));
    if (!Number.isFinite(value)) {
      throw new JsonSyntaxError("Non-finite number.");
    }
    return value;
  }

  #isDigit(character: string | undefined): boolean {
    return (
      character !== undefined && character >= "0" && character <= "9"
    );
  }
}

export function parseJsonBodyText(text: string): unknown {
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (normalized.trim().length === 0) {
    throw invalidJson("The request body must not be empty.");
  }
  try {
    return new StrictJsonParser(normalized).parse();
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw invalidJson("The request body must be valid JSON.");
    }
    throw error;
  }
}

export function requireJsonObject(value: unknown, field: string): JsonRecord {
  if (!isRecord(value)) {
    throw invalidRequest(`${field} must be a JSON object.`, field);
  }
  return value;
}

function safeFieldName(key: string): string | undefined {
  return SAFE_FIELD_PATTERN.test(key) ? key : undefined;
}

function assertAllowedKeys(
  object: JsonRecord,
  allowed: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      throw invalidRequest(
        `${field} contains an unsupported field.`,
        safeFieldName(key),
      );
    }
  }
}

function requireString(
  object: JsonRecord,
  key: string,
  field: string,
): string {
  const value = object[key];
  if (typeof value !== "string") {
    throw invalidRequest(`${field} must be a string.`, field);
  }
  return value;
}

function optionalString(
  object: JsonRecord,
  key: string,
  field: string,
): string | undefined {
  const value = object[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw invalidRequest(`${field} must be a string.`, field);
  }
  return value;
}

function optionalBoolean(
  object: JsonRecord,
  key: string,
  field: string,
): boolean | undefined {
  const value = object[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw invalidRequest(`${field} must be a boolean.`, field);
  }
  return value;
}

function optionalNullableString(
  object: JsonRecord,
  key: string,
  field: string,
): string | null | undefined {
  const value = object[key];
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw invalidRequest(`${field} must be null or a string.`, field);
  }
  return value;
}

function requireBoolean(
  object: JsonRecord,
  key: string,
  field: string,
): boolean {
  const value = object[key];
  if (typeof value !== "boolean") {
    throw invalidRequest(`${field} must be a boolean.`, field);
  }
  return value;
}

function requireStringArray(
  object: JsonRecord,
  key: string,
  field: string,
): readonly string[] {
  const value = object[key];
  if (!Array.isArray(value)) {
    throw invalidRequest(`${field} must be an array of strings.`, field);
  }
  return value.map((entry, index) => {
    if (typeof entry !== "string") {
      throw invalidRequest(
        `${field}[${String(index)}] must be a string.`,
        `${field}[${String(index)}]`,
      );
    }
    return entry;
  });
}

export function requireExpectedRevision(object: JsonRecord): number {
  const value = object["expectedRevision"];
  if (value === undefined) {
    throw invalidRequest("expectedRevision is required.", "expectedRevision");
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw invalidRequest(
      "expectedRevision must be a positive safe integer.",
      "expectedRevision",
    );
  }
  return value;
}

const MAX_EXPECTED_VERSIONS = 10_000;

/**
 * entity-version opt-in entity read set. Absent means the legacy project-revision
 * condition; present switches the command to entity-version conflict checks.
 */
export function readExpectedVersions(
  object: JsonRecord,
): readonly EntityVersionRef[] | undefined {
  const value = object["expectedVersions"];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw invalidRequest(
      "expectedVersions must be an array.",
      "expectedVersions",
    );
  }
  if (value.length > MAX_EXPECTED_VERSIONS) {
    throw invalidRequest(
      `expectedVersions must not exceed ${String(MAX_EXPECTED_VERSIONS)} entries.`,
      "expectedVersions",
    );
  }
  return value.map((entry, index) => {
    const field = `expectedVersions[${String(index)}]`;
    const item = requireJsonObject(entry, field);
    assertAllowedKeys(item, ["entityType", "entityId", "version"], field);
    const entityType = requireString(item, "entityType", `${field}.entityType`);
    if (!(ENTITY_TYPES as readonly string[]).includes(entityType)) {
      throw invalidRequest(
        `${field}.entityType is not a supported entity type.`,
        `${field}.entityType`,
      );
    }
    const entityId = requireString(item, "entityId", `${field}.entityId`);
    if (entityId.length === 0) {
      throw invalidRequest(
        `${field}.entityId must be a non-empty string.`,
        `${field}.entityId`,
      );
    }
    const version = item["version"];
    if (
      typeof version !== "number" ||
      !Number.isSafeInteger(version) ||
      version < 1
    ) {
      throw invalidRequest(
        `${field}.version must be a positive safe integer.`,
        `${field}.version`,
      );
    }
    return {
      entityType: entityType as EntityType,
      entityId: requireString(item, "entityId", `${field}.entityId`),
      version,
    };
  });
}

function readExpectations(
  object: JsonRecord,
): readonly BriefExpectationInput[] | undefined {
  const value = object["expectations"];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw invalidRequest("expectations must be an array.", "expectations");
  }
  return value.map((entry, index) => {
    const field = `expectations[${String(index)}]`;
    const item = requireJsonObject(entry, field);
    assertAllowedKeys(item, ["id", "description", "kind"], field);
    return {
      id: requireString(item, "id", `${field}.id`),
      description: requireString(
        item,
        "description",
        `${field}.description`,
      ),
      kind: requireString(item, "kind", `${field}.kind`),
    };
  });
}

function readAcceptance(
  object: JsonRecord,
): readonly AcceptanceCriterion[] | undefined {
  const value = object["acceptance"];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw invalidRequest("acceptance must be an array.", "acceptance");
  }
  return value.map((entry, index) => {
    const field = `acceptance[${String(index)}]`;
    const item = requireJsonObject(entry, field);
    assertAllowedKeys(item, ["id", "description"], field);
    return {
      id: requireString(item, "id", `${field}.id`),
      description: requireString(
        item,
        "description",
        `${field}.description`,
      ),
    };
  });
}

function readExcludedBriefs(
  object: JsonRecord,
): readonly ReleaseBriefExclusion[] {
  const value = object["excludedBriefs"];
  if (value === undefined) {
    throw invalidRequest("excludedBriefs is required.", "excludedBriefs");
  }
  if (!Array.isArray(value)) {
    throw invalidRequest("excludedBriefs must be an array.", "excludedBriefs");
  }
  return value.map((entry, index) => {
    const field = `excludedBriefs[${String(index)}]`;
    const brief = requireJsonObject(entry, field);
    assertAllowedKeys(brief, ["briefId", "reason"], field);
    return {
      briefId: requireString(brief, "briefId", `${field}.briefId`),
      reason: requireString(brief, "reason", `${field}.reason`),
    };
  });
}

function readCompletion(
  object: JsonRecord,
): ItemCompletionInput | null | undefined {
  const value = object["completion"];
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  const field = "completion";
  const item = requireJsonObject(value, field);
  assertAllowedKeys(
    item,
    ["resolution", "evidenceRefs", "duplicateOf"],
    field,
  );
  const resolution = requireString(item, "resolution", "completion.resolution");
  const evidenceRefs =
    item["evidenceRefs"] === undefined
      ? []
      : requireStringArray(item, "evidenceRefs", "completion.evidenceRefs");
  const duplicateOf = optionalNullableString(
    item,
    "duplicateOf",
    "completion.duplicateOf",
  );
  return {
    resolution,
    evidenceRefs,
    ...(duplicateOf === undefined ? {} : { duplicateOf }),
  };
}

function readMembershipRole(body: JsonRecord): MembershipRole {
  const role = requireString(body, "role", "role");
  if (!(MEMBERSHIP_ROLES as readonly string[]).includes(role)) {
    throw invalidRequest("role must be a supported membership role.", "role");
  }
  return role as MembershipRole;
}

export function parseGrantMembershipBody(
  body: JsonRecord,
): GrantMembershipCommand {
  assertAllowedKeys(
    body,
    ["expectedRevision", "principalId", "role"],
    "body",
  );
  return {
    expectedRevision: requireExpectedRevision(body),
    principalId: requireString(body, "principalId", "principalId"),
    role: readMembershipRole(body),
  };
}

export function parseChangeMembershipRoleBody(
  body: JsonRecord,
): Omit<ChangeMembershipRoleCommand, "membershipId"> {
  assertAllowedKeys(body, ["expectedRevision", "role"], "body");
  return {
    expectedRevision: requireExpectedRevision(body),
    role: readMembershipRole(body),
  };
}

export function parseRevokeMembershipBody(
  body: JsonRecord,
): Omit<RevokeMembershipCommand, "membershipId"> {
  assertAllowedKeys(body, ["expectedRevision"], "body");
  return { expectedRevision: requireExpectedRevision(body) };
}

export function parseBootstrapProjectBody(
  body: JsonRecord,
): BootstrapProjectCommand {
  // HTTP API.1: the client no longer supplies a project id. A legacy `id`
  // field is an unsupported key and is rejected before any Storage call.
  assertAllowedKeys(body, ["name", "objective"], "body");
  const objective = optionalNullableString(body, "objective", "objective");
  return {
    name: requireString(body, "name", "name"),
    ...(objective === undefined ? {} : { objective }),
  };
}

export function parseUpdateProjectBody(
  body: JsonRecord,
): UpdateProjectCommand {
  assertAllowedKeys(body, ["expectedRevision", "name", "objective"], "body");
  const expectedRevision = requireExpectedRevision(body);
  const name = optionalString(body, "name", "name");
  const objective = optionalNullableString(body, "objective", "objective");
  if (name === undefined && objective === undefined) {
    throw invalidRequest(
      "At least one of name or objective is required.",
      "name",
    );
  }
  return {
    expectedRevision,
    ...(name === undefined ? {} : { name }),
    ...(objective === undefined ? {} : { objective }),
  };
}

export function parseCaptureBriefBody(body: JsonRecord): CaptureBriefCommand {
  assertAllowedKeys(
    body,
    [
      "expectedRevision",
      "expectedVersions",
      "id",
      "title",
      "statement",
      "summary",
      "expectations",
    ],
    "body",
  );
  const summary = optionalNullableString(body, "summary", "summary");
  const expectations = readExpectations(body);
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    id: requireString(body, "id", "id"),
    title: requireString(body, "title", "title"),
    statement: requireString(body, "statement", "statement"),
    ...(summary === undefined ? {} : { summary }),
    ...(expectations === undefined ? {} : { expectations }),
  };
}

export function parseUpdateBriefBody(body: JsonRecord): UpdateBriefCommand {
  assertAllowedKeys(
    body,
    ["expectedRevision", "expectedVersions", "title", "summary", "expectations"],
    "body",
  );
  const title = optionalString(body, "title", "title");
  const summary = optionalNullableString(body, "summary", "summary");
  const expectations = readExpectations(body);
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    ...(title === undefined ? {} : { title }),
    ...(summary === undefined ? {} : { summary }),
    ...(expectations === undefined ? {} : { expectations }),
  };
}

export function parseLinkBriefBody(body: JsonRecord): LinkBriefCommand {
  assertAllowedKeys(
    body,
    [
      "expectedRevision",
      "expectedVersions",
      "itemIds",
      "decisionIds",
      "removeDecisionIds",
      "milestoneId",
    ],
    "body",
  );
  const itemIds =
    body["itemIds"] === undefined
      ? undefined
      : requireStringArray(body, "itemIds", "itemIds");
  const decisionIds =
    body["decisionIds"] === undefined
      ? undefined
      : requireStringArray(body, "decisionIds", "decisionIds");
  const removeDecisionIds =
    body["removeDecisionIds"] === undefined
      ? undefined
      : requireStringArray(body, "removeDecisionIds", "removeDecisionIds");
  const milestoneId = optionalNullableString(
    body,
    "milestoneId",
    "milestoneId",
  );
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    ...(itemIds === undefined ? {} : { itemIds }),
    ...(decisionIds === undefined ? {} : { decisionIds }),
    ...(removeDecisionIds === undefined ? {} : { removeDecisionIds }),
    ...(milestoneId === undefined ? {} : { milestoneId }),
  };
}

export function parseTransitionBriefBody(
  body: JsonRecord,
): TransitionBriefCommand {
  assertAllowedKeys(body, ["expectedRevision", "expectedVersions", "to"], "body");
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    to: requireString(body, "to", "to"),
  };
}

export function parseCreateItemBody(body: JsonRecord): CreateItemCommand {
  assertAllowedKeys(
    body,
    [
      "expectedRevision",
      "expectedVersions",
      "id",
      "title",
      "originBriefId",
      "kind",
      "priority",
      "objective",
      "parentId",
      "dependencies",
      "milestoneId",
      "branch",
      "acceptance",
    ],
    "body",
  );
  const kind = optionalString(body, "kind", "kind");
  const priority = optionalString(body, "priority", "priority");
  const objective = optionalNullableString(body, "objective", "objective");
  const originBriefId = optionalNullableString(
    body,
    "originBriefId",
    "originBriefId",
  );
  const parentId = optionalNullableString(body, "parentId", "parentId");
  const dependencies = readDependencies(body);
  const milestoneId = optionalNullableString(
    body,
    "milestoneId",
    "milestoneId",
  );
  const branch = optionalNullableString(body, "branch", "branch");
  const acceptance = readAcceptance(body);
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    id: requireString(body, "id", "id"),
    title: requireString(body, "title", "title"),
    ...(originBriefId === undefined ? {} : { originBriefId }),
    ...(kind === undefined ? {} : { kind }),
    ...(priority === undefined ? {} : { priority }),
    ...(objective === undefined ? {} : { objective }),
    ...(parentId === undefined ? {} : { parentId }),
    ...(dependencies === undefined ? {} : { dependencies }),
    ...(milestoneId === undefined ? {} : { milestoneId }),
    ...(branch === undefined ? {} : { branch }),
    ...(acceptance === undefined ? {} : { acceptance }),
  };
}

export function parseUpdateItemBody(body: JsonRecord): UpdateItemCommand {
  assertAllowedKeys(
    body,
    [
      "expectedRevision",
      "expectedVersions",
      "title",
      "objective",
      "kind",
      "priority",
      "parentId",
      "dependencies",
      "milestoneId",
      "originBriefId",
      "branch",
      "acceptance",
    ],
    "body",
  );
  const title = optionalString(body, "title", "title");
  const objective = optionalNullableString(body, "objective", "objective");
  const kind = optionalString(body, "kind", "kind");
  const priority = optionalString(body, "priority", "priority");
  const parentId = optionalNullableString(body, "parentId", "parentId");
  const originBriefId = optionalNullableString(
    body,
    "originBriefId",
    "originBriefId",
  );
  const dependencies = readDependencies(body);
  const milestoneId = optionalNullableString(
    body,
    "milestoneId",
    "milestoneId",
  );
  const branch = optionalNullableString(body, "branch", "branch");
  const acceptance = readAcceptance(body);
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    ...(title === undefined ? {} : { title }),
    ...(objective === undefined ? {} : { objective }),
    ...(kind === undefined ? {} : { kind }),
    ...(priority === undefined ? {} : { priority }),
    ...(parentId === undefined ? {} : { parentId }),
    ...(dependencies === undefined ? {} : { dependencies }),
    ...(milestoneId === undefined ? {} : { milestoneId }),
    ...(originBriefId === undefined ? {} : { originBriefId }),
    ...(branch === undefined ? {} : { branch }),
    ...(acceptance === undefined ? {} : { acceptance }),
  };
}

/** One append-only Brief entry; the body is preserved verbatim. */
export function parseAppendBriefEntryBody(
  body: JsonRecord,
): AppendBriefEntryCommand {
  assertAllowedKeys(
    body,
    ["expectedRevision", "expectedVersions", "entryKind", "body"],
    "body",
  );
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    entryKind: requireString(body, "entryKind", "entryKind"),
    body: requireString(body, "body", "body"),
  };
}

export function parseTransitionItemBody(
  body: JsonRecord,
): TransitionItemCommand {
  assertAllowedKeys(
    body,
    ["expectedRevision", "expectedVersions", "to", "completion"],
    "body",
  );
  const completion = readCompletion(body);
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    to: requireString(body, "to", "to"),
    ...(completion === undefined ? {} : { completion }),
  };
}

export function parseBlockItemBody(body: JsonRecord): BlockItemCommand {
  assertAllowedKeys(
    body,
    ["expectedRevision", "expectedVersions", "blocked", "reason"],
    "body",
  );
  const reason = optionalNullableString(body, "reason", "reason");
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    blocked: requireBoolean(body, "blocked", "blocked"),
    ...(reason === undefined ? {} : { reason }),
  };
}

export function parseCreateMilestoneBody(
  body: JsonRecord,
): CreateMilestoneCommand {
  assertAllowedKeys(
    body,
    ["expectedRevision", "expectedVersions", "id", "name", "objective", "targetDate"],
    "body",
  );
  const objective = optionalNullableString(body, "objective", "objective");
  const targetDate = optionalNullableString(
    body,
    "targetDate",
    "targetDate",
  );
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    id: requireString(body, "id", "id"),
    name: requireString(body, "name", "name"),
    ...(objective === undefined ? {} : { objective }),
    ...(targetDate === undefined ? {} : { targetDate }),
  };
}

export function parseUpdateMilestoneBody(
  body: JsonRecord,
): UpdateMilestoneCommand {
  assertAllowedKeys(
    body,
    ["expectedRevision", "expectedVersions", "name", "objective", "targetDate"],
    "body",
  );
  const name = optionalString(body, "name", "name");
  const objective = optionalNullableString(body, "objective", "objective");
  const targetDate = optionalNullableString(
    body,
    "targetDate",
    "targetDate",
  );
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    ...(name === undefined ? {} : { name }),
    ...(objective === undefined ? {} : { objective }),
    ...(targetDate === undefined ? {} : { targetDate }),
  };
}

export function parseCancelMilestoneBody(
  body: JsonRecord,
): CancelMilestoneCommand {
  assertAllowedKeys(body, ["expectedRevision", "expectedVersions"], "body");
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
  };
}


export function parseCreateConsolePairingBody(body: JsonRecord): {
  readonly label: string | null;
  readonly ttlSeconds: number | null;
} {
  assertAllowedKeys(body, ["label", "ttlSeconds"], "body");
  let label: string | null = null;
  const rawLabel = body["label"];
  if (rawLabel !== undefined) {
    if (typeof rawLabel !== "string") {
      throw invalidRequest("label must be a string.", "label");
    }
    const trimmed = rawLabel.trim();
    if (trimmed.length === 0 || trimmed.length > 80) {
      throw invalidRequest("label must be 1-80 characters.", "label");
    }
    label = trimmed;
  }
  let ttlSeconds: number | null = null;
  const rawTtl = body["ttlSeconds"];
  if (rawTtl !== undefined) {
    if (
      typeof rawTtl !== "number" ||
      !Number.isSafeInteger(rawTtl) ||
      rawTtl < 1 ||
      rawTtl > 600
    ) {
      throw invalidRequest(
        "ttlSeconds must be an integer between 1 and 600.",
        "ttlSeconds",
      );
    }
    ttlSeconds = rawTtl;
  }
  return { label, ttlSeconds };
}

export function parseConsolePairingExchangeBody(body: JsonRecord): {
  readonly code: string;
  readonly rememberDevice: boolean;
} {
  assertAllowedKeys(body, ["code", "rememberDevice"], "body");
  const code = body["code"];
  if (typeof code !== "string" || code.length < 8 || code.length > 16) {
    throw invalidRequest("code is required.", "code");
  }
  return {
    code,
    rememberDevice: optionalBoolean(body, "rememberDevice", "rememberDevice") ?? false,
  };
}

export function parseCreateConsoleSessionBody(body: JsonRecord): {
  readonly rememberDevice: boolean;
} {
  assertAllowedKeys(body, ["rememberDevice"], "body");
  return {
    rememberDevice: optionalBoolean(body, "rememberDevice", "rememberDevice") ?? false,
  };
}

function requireBoundedString(
  object: JsonRecord,
  key: string,
  field: string,
  min: number,
  max: number,
): string {
  const value = requireString(object, key, field);
  if (value.length < min || value.length > max) {
    throw invalidRequest(
      `${field} must be ${String(min)}-${String(max)} characters.`,
      field,
    );
  }
  return value;
}

export function parseLoginBody(body: JsonRecord): {
  readonly loginName: string;
  readonly password: string;
  readonly rememberDevice: boolean;
} {
  assertAllowedKeys(body, ["loginName", "password", "rememberDevice"], "body");
  return {
    loginName: requireBoundedString(body, "loginName", "loginName", 1, 64),
    password: requireBoundedString(body, "password", "password", 1, 256),
    rememberDevice:
      optionalBoolean(body, "rememberDevice", "rememberDevice") ?? false,
  };
}

export function parseInvitationExchangeBody(body: JsonRecord): {
  readonly code: string;
  readonly password: string;
  readonly rememberDevice: boolean;
} {
  assertAllowedKeys(body, ["code", "password", "rememberDevice"], "body");
  const code = requireBoundedString(body, "code", "code", 8, 16);
  return {
    code,
    password: requireBoundedString(body, "password", "password", 1, 256),
    rememberDevice:
      optionalBoolean(body, "rememberDevice", "rememberDevice") ?? false,
  };
}

export function parseChangePasswordBody(body: JsonRecord): {
  readonly currentPassword: string;
  readonly newPassword: string;
} {
  assertAllowedKeys(body, ["currentPassword", "newPassword"], "body");
  return {
    currentPassword: requireBoundedString(
      body,
      "currentPassword",
      "currentPassword",
      1,
      256,
    ),
    newPassword: requireBoundedString(body, "newPassword", "newPassword", 1, 256),
  };
}

export function parseCreatePrincipalBody(body: JsonRecord): {
  readonly displayName: string;
  readonly loginName: string;
} {
  assertAllowedKeys(body, ["displayName", "loginName"], "body");
  return {
    displayName: requireBoundedString(
      body,
      "displayName",
      "displayName",
      1,
      80,
    ),
    loginName: requireBoundedString(body, "loginName", "loginName", 1, 64),
  };
}

export function parseCreateAgentBody(body: JsonRecord): {
  readonly displayName: string;
} {
  assertAllowedKeys(body, ["displayName"], "body");
  return {
    displayName: requireBoundedString(
      body,
      "displayName",
      "displayName",
      1,
      80,
    ),
  };
}

export function parseIssueAgentCredentialBody(body: JsonRecord): {
  readonly ttlSeconds: number | null;
} {
  assertAllowedKeys(body, ["ttlSeconds"], "body");
  const raw = body["ttlSeconds"];
  if (raw === undefined || raw === null) {
    return { ttlSeconds: null };
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw <= 0 ||
    raw > 366 * 24 * 60 * 60
  ) {
    throw invalidRequest(
      "ttlSeconds must be a positive integer within one year.",
      "ttlSeconds",
    );
  }
  return { ttlSeconds: raw };
}

export function parseIssueUserCredentialBody(body: JsonRecord): {
  readonly label: string;
  readonly ttlSeconds: number | null;
} {
  assertAllowedKeys(body, ["label", "ttlSeconds"], "body");
  return {
    label: requireBoundedString(body, "label", "label", 1, 64),
    ttlSeconds: readOptionalTtlSeconds(body),
  };
}

export function parseRotateUserCredentialBody(body: JsonRecord): {
  readonly label: string | null;
  readonly ttlSeconds: number | null;
} {
  assertAllowedKeys(body, ["label", "ttlSeconds"], "body");
  const rawLabel = body["label"];
  return {
    label:
      rawLabel === undefined || rawLabel === null
        ? null
        : requireBoundedString(body, "label", "label", 1, 64),
    ttlSeconds: readOptionalTtlSeconds(body),
  };
}

function readOptionalTtlSeconds(body: JsonRecord): number | null {
  const raw = body["ttlSeconds"];
  if (raw === undefined || raw === null) {
    return null;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw <= 0 ||
    raw > 366 * 24 * 60 * 60
  ) {
    throw invalidRequest(
      "ttlSeconds must be a positive integer within one year.",
      "ttlSeconds",
    );
  }
  return raw;
}

export function parseSetAgentPolicyBody(body: JsonRecord): {
  readonly policy: "auto" | "review";
} {
  assertAllowedKeys(body, ["registrationPolicy"], "body");
  const policy = requireString(body, "registrationPolicy", "registrationPolicy");
  if (policy !== "auto" && policy !== "review") {
    throw invalidRequest(
      "registrationPolicy must be auto or review.",
      "registrationPolicy",
    );
  }
  return { policy };
}

export function parseIssueInvitationBody(body: JsonRecord): {
  readonly principalId: string;
  readonly purpose: "invite" | "reset";
} {
  assertAllowedKeys(body, ["principalId", "purpose"], "body");
  const purpose = requireString(body, "purpose", "purpose");
  if (purpose !== "invite" && purpose !== "reset") {
    throw invalidRequest("purpose must be invite or reset.", "purpose");
  }
  return {
    principalId: requireBoundedString(body, "principalId", "principalId", 1, 200),
    purpose,
  };
}

export function parseEmptyBody(body: JsonRecord): void {
  assertAllowedKeys(body, [], "body");
}

export function parsePrepareReleaseBody(
  body: JsonRecord,
): PrepareReleaseCommand {
  assertAllowedKeys(
    body,
    [
      "expectedRevision",
      "expectedVersions",
      "id",
      "milestoneId",
      "version",
      "tag",
      "notes",
      "includedBriefIds",
      "excludedBriefs",
    ],
    "body",
  );
  const tag = optionalString(body, "tag", "tag");
  const notes = optionalNullableString(body, "notes", "notes");
  if (body["includedBriefIds"] === undefined) {
    throw invalidRequest("includedBriefIds is required.", "includedBriefIds");
  }
  const includedBriefIds = requireStringArray(
    body,
    "includedBriefIds",
    "includedBriefIds",
  );
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    id: requireString(body, "id", "id"),
    milestoneId: requireString(body, "milestoneId", "milestoneId"),
    version: requireString(body, "version", "version"),
    ...(tag === undefined ? {} : { tag }),
    ...(notes === undefined ? {} : { notes }),
    includedBriefIds,
    excludedBriefs: readExcludedBriefs(body),
  };
}

/** Publish and discard accept only the expected revision; path names the slice. */
export function parseReleaseStateBody(body: JsonRecord): {
  readonly expectedRevision: number;
  readonly expectedVersions: readonly EntityVersionRef[] | undefined;
} {
  assertAllowedKeys(body, ["expectedRevision", "expectedVersions"], "body");
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
  };
}

export function parseRecordDecisionBody(
  body: JsonRecord,
): RecordDecisionCommand {
  assertAllowedKeys(
    body,
    [
      "expectedRevision",
      "expectedVersions",
      "id",
      "title",
      "rationale",
      "decidedAt",
      "status",
    ],
    "body",
  );
  const status = optionalString(body, "status", "status");
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
    id: requireString(body, "id", "id"),
    title: requireString(body, "title", "title"),
    rationale: requireString(body, "rationale", "rationale"),
    decidedAt: requireString(body, "decidedAt", "decidedAt"),
    ...(status === undefined ? {} : { status }),
  };
}

export function parseSupersedeDecisionBody(
  body: JsonRecord,
): SupersedeDecisionCommand {
  assertAllowedKeys(body, ["expectedRevision", "expectedVersions"], "body");
  return {
    expectedRevision: requireExpectedRevision(body),
    expectedVersions: readExpectedVersions(body),
  };
}

export function readQueryParameters(
  url: URL,
  allowed: readonly string[],
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of new Set(url.searchParams.keys())) {
    if (!allowed.includes(key)) {
      throw invalidRequest(
        "The request URL contains an unsupported query parameter.",
        safeFieldName(key),
      );
    }
    const values = url.searchParams.getAll(key);
    if (values.length !== 1) {
      throw invalidRequest(
        "Query parameters must not be repeated.",
        safeFieldName(key),
      );
    }
    result[key] = values[0] ?? "";
  }
  return result;
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;
export const MAX_ITEM_DEPENDENCIES = 100;
const MAX_CURSOR_LENGTH = 1000;

function readDependencies(
  body: JsonRecord,
): readonly string[] | undefined {
  if (body["dependencies"] === undefined) {
    return undefined;
  }
  const dependencies = requireStringArray(
    body,
    "dependencies",
    "dependencies",
  );
  if (dependencies.length > MAX_ITEM_DEPENDENCIES) {
    throw invalidRequest(
      `dependencies must contain at most ${String(MAX_ITEM_DEPENDENCIES)} IDs.`,
      "dependencies",
    );
  }
  return dependencies;
}

export function readListLimit(
  value: string | undefined,
  field = "limit",
): number {
  if (value === undefined) {
    return DEFAULT_PAGE_LIMIT;
  }
  if (!/^[1-9]\d*$/u.test(value)) {
    throw invalidRequest(
      `${field} must be an integer between 1 and ${String(MAX_PAGE_LIMIT)}.`,
      field,
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_PAGE_LIMIT) {
    throw invalidRequest(
      `${field} must be an integer between 1 and ${String(MAX_PAGE_LIMIT)}.`,
      field,
    );
  }
  return parsed;
}

export function readListCursor(
  value: string | undefined,
  field = "cursor",
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value.length === 0 || value.length > MAX_CURSOR_LENGTH) {
    throw invalidRequest(
      `${field} must be a non-empty string of at most ${String(MAX_CURSOR_LENGTH)} characters.`,
      field,
    );
  }
  return value;
}

export function readEntityType(value: string | undefined): EntityType {
  if (value === undefined) {
    throw invalidRequest("type is required.", "type");
  }
  if (!(ENTITY_TYPES as readonly string[]).includes(value)) {
    throw invalidRequest(
      `type must be one of: ${ENTITY_TYPES.join(", ")}.`,
      "type",
    );
  }
  return value as EntityType;
}

const MAX_ENTITY_LIST_FILTER_LENGTH = 200;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/u;

/**
 * Validates one optional entity-list data filter (`status`, `milestoneId`,
 * `originBriefId`). The value is an opaque exact-match string, so no Core status
 * vocabulary is re-implemented here.
 */
export function readEntityListFilter(
  value: string | undefined,
  field: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    value.length === 0 ||
    value.length > MAX_ENTITY_LIST_FILTER_LENGTH ||
    value.trim() !== value ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    throw invalidRequest(
      `${field} must be 1-200 characters with no surrounding whitespace or control characters.`,
      field,
    );
  }
  return value;
}

export function readEntityListView(
  value: string | undefined,
): EntityListView | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!(ENTITY_LIST_VIEWS as readonly string[]).includes(value)) {
    throw invalidRequest(
      `view must be one of: ${ENTITY_LIST_VIEWS.join(", ")}.`,
      "view",
    );
  }
  return value as EntityListView;
}

const AGENT_AUTHORIZATION_CLIENT_ID_BODY = "pm-cli";
const AGENT_AUTHORIZATION_REDIRECT_URI_PATTERN =
  /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/callback$/u;
const AGENT_AUTHORIZATION_CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const AGENT_AUTHORIZATION_CODE_VERIFIER_PATTERN = /^[A-Za-z0-9_-]{43,128}$/u;
const AGENT_AUTHORIZATION_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

function readAgentAuthorizationLabel(body: JsonRecord): string | null {
  const raw = body["label"];
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    throw invalidRequest("label must be a string.", "label");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    throw invalidRequest("label must be 1-64 characters.", "label");
  }
  return trimmed;
}

function readOptionalIdField(
  body: JsonRecord,
  key: "projectId" | "agentId",
): string | null {
  const raw = body[key];
  if (raw === undefined || raw === null) {
    return null;
  }
  return requireBoundedString(body, key, key, 1, 200);
}

/**
 * Shared shape of the two human confirmation endpoints (browser authorization items 2/3):
 * the public client id, the loopback callback and a S256 PKCE challenge are
 * mandatory; the project, agent and label are optional here.
 */
function readAgentAuthorizationRequestBase(body: JsonRecord): {
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly projectId: string | null;
  readonly agentId: string | null;
  readonly label: string | null;
} {
  const clientId = requireString(body, "clientId", "clientId");
  if (clientId !== AGENT_AUTHORIZATION_CLIENT_ID_BODY) {
    throw invalidRequest("clientId must be pm-cli.", "clientId");
  }
  const redirectUri = requireString(body, "redirectUri", "redirectUri");
  if (!AGENT_AUTHORIZATION_REDIRECT_URI_PATTERN.test(redirectUri)) {
    throw invalidRequest(
      "redirectUri must be http://127.0.0.1:<port>/callback.",
      "redirectUri",
    );
  }
  const codeChallenge = requireString(body, "codeChallenge", "codeChallenge");
  if (!AGENT_AUTHORIZATION_CODE_CHALLENGE_PATTERN.test(codeChallenge)) {
    throw invalidRequest(
      "codeChallenge must be a 43-character base64url value.",
      "codeChallenge",
    );
  }
  const method = body["codeChallengeMethod"];
  if (method === undefined) {
    throw invalidRequest("codeChallengeMethod is required.", "codeChallengeMethod");
  }
  if (method !== "S256") {
    throw invalidRequest("codeChallengeMethod must be S256.", "codeChallengeMethod");
  }
  return {
    redirectUri,
    codeChallenge,
    projectId: readOptionalIdField(body, "projectId"),
    agentId: readOptionalIdField(body, "agentId"),
    label: readAgentAuthorizationLabel(body),
  };
}

export function parseAgentAuthorizationContextBody(body: JsonRecord): {
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly projectId: string | null;
  readonly agentId: string | null;
  readonly label: string | null;
} {
  assertAllowedKeys(
    body,
    [
      "clientId",
      "redirectUri",
      "codeChallenge",
      "codeChallengeMethod",
      "projectId",
      "agentId",
      "label",
    ],
    "body",
  );
  return readAgentAuthorizationRequestBase(body);
}

export function parseAgentAuthorizationIssueBody(body: JsonRecord): {
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly projectId: string;
  readonly agentId: string;
  readonly label: string | null;
} {
  assertAllowedKeys(
    body,
    [
      "clientId",
      "redirectUri",
      "codeChallenge",
      "codeChallengeMethod",
      "projectId",
      "agentId",
      "label",
    ],
    "body",
  );
  const base = readAgentAuthorizationRequestBase(body);
  if (base.projectId === null || base.agentId === null) {
    throw invalidRequest(
      "projectId and agentId are required.",
      base.projectId === null ? "projectId" : "agentId",
    );
  }
  return {
    redirectUri: base.redirectUri,
    codeChallenge: base.codeChallenge,
    projectId: base.projectId,
    agentId: base.agentId,
    label: base.label,
  };
}

/**
 * Loopback token exchange body (browser authorization item 4). Shape errors are ordinary
 * 400s; every credential-level failure is reported by the handler as one
 * uniform 401.
 */
export function parseAgentAuthorizationTokenBody(body: JsonRecord): {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
} {
  assertAllowedKeys(
    body,
    ["grantType", "code", "codeVerifier", "redirectUri"],
    "body",
  );
  const grantType = body["grantType"];
  if (grantType !== "authorization_code") {
    throw invalidRequest(
      "grantType must be authorization_code.",
      "grantType",
    );
  }
  const code = requireString(body, "code", "code");
  if (!AGENT_AUTHORIZATION_CODE_PATTERN.test(code)) {
    throw invalidRequest("code is invalid.", "code");
  }
  const codeVerifier = requireString(body, "codeVerifier", "codeVerifier");
  if (!AGENT_AUTHORIZATION_CODE_VERIFIER_PATTERN.test(codeVerifier)) {
    throw invalidRequest("codeVerifier is invalid.", "codeVerifier");
  }
  const redirectUri = requireString(body, "redirectUri", "redirectUri");
  if (!AGENT_AUTHORIZATION_REDIRECT_URI_PATTERN.test(redirectUri)) {
    throw invalidRequest(
      "redirectUri must be http://127.0.0.1:<port>/callback.",
      "redirectUri",
    );
  }
  return { code, codeVerifier, redirectUri };
}
