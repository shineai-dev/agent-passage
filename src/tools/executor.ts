import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";

import type {
  AgentAccess,
  AgentToolInvocation,
} from "../adapters/types.js";
import type { CatalogTool } from "./catalog.js";

export interface ToolExecutorOptions {
  tools: readonly CatalogTool[];
  getAccess(): AgentAccess | undefined | Promise<AgentAccess | undefined>;
}

export class ToolAccessDeniedError extends Error {
  readonly toolName: string;

  constructor(toolName: string, reason: string) {
    super(reason);
    this.name = "ToolAccessDeniedError";
    this.toolName = toolName;
  }
}

export class ToolInputError extends Error {
  readonly toolName: string;
  readonly inputPath?: string;

  constructor(toolName: string, message: string, inputPath?: string) {
    super(message);
    this.name = "ToolInputError";
    this.toolName = toolName;
    if (inputPath !== undefined) {
      this.inputPath = inputPath;
    }
  }
}

const DRAFT_07_SCHEMA_URI = "http://json-schema.org/draft-07/schema#";
const SUPPORTED_SCHEMA_URIS = new Set([
  DRAFT_07_SCHEMA_URI,
  "http://json-schema.org/draft-07/schema",
  "https://json-schema.org/draft-07/schema#",
  "https://json-schema.org/draft-07/schema",
]);

const ajv = new Ajv({
  addUsedSchema: false,
  allErrors: false,
  allowUnionTypes: true,
  coerceTypes: false,
  logger: false,
  removeAdditional: false,
  strict: true,
  useDefaults: false,
  validateFormats: false,
  verbose: true,
});
const validators = new WeakMap<object, ValidateFunction>();

export class ToolExecutor {
  private readonly tools: ReadonlyMap<string, CatalogTool>;
  private readonly getAccess: ToolExecutorOptions["getAccess"];

  constructor(options: ToolExecutorOptions) {
    this.tools = new Map(options.tools.map((tool) => [tool.name, tool]));
    this.getAccess = options.getAccess;
  }

  async execute(
    name: string,
    input: unknown,
    invocation: AgentToolInvocation,
  ): Promise<unknown> {
    invocation.signal?.throwIfAborted();
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolInputError(name, `Tool "${name}" is not available.`);
    }

    const access = await this.getAccess();
    assertToolAccess(tool, access);
    validateJsonSchema(name, tool.inputSchema, input, "$");
    invocation.signal?.throwIfAborted();

    return tool.execute(input, invocation);
  }
}

export function assertToolAccess(
  tool: CatalogTool,
  access: AgentAccess | undefined,
): void {
  if (access !== "read-only" && access !== "read-write") {
    throw new ToolAccessDeniedError(
      tool.name,
      `Tool "${tool.name}" cannot run because session access is unavailable.`,
    );
  }
  if (tool.minimumAccess === "write" && access !== "read-write") {
    throw new ToolAccessDeniedError(
      tool.name,
      `Tool "${tool.name}" requires read-write access.`,
    );
  }
}

export function validateJsonSchema(
  toolName: string,
  schema: unknown,
  value: unknown,
  inputPath = "$",
): void {
  if (schema === undefined || schema === true) {
    return;
  }
  if (schema === false) {
    throw new ToolInputError(toolName, `Input is not allowed at ${inputPath}.`);
  }
  if (!isRecord(schema)) {
    throw new ToolInputError(
      toolName,
      `Invalid input schema at ${inputPath}.`,
    );
  }

  const validate = getValidator(toolName, schema, inputPath);
  if (validate(value)) {
    return;
  }

  const error = validate.errors?.findLast(
    ({ keyword }) => keyword === "anyOf" || keyword === "oneOf",
  ) ?? validate.errors?.[0];
  if (!error) {
    throw new ToolInputError(
      toolName,
      `Input at ${inputPath} does not satisfy the schema.`,
      inputPath,
    );
  }
  throw validationError(toolName, error, value, inputPath);
}

function getValidator(
  toolName: string,
  schema: Record<string, unknown>,
  inputPath: string,
): ValidateFunction {
  const cached = validators.get(schema);
  if (cached) {
    return cached;
  }
  if (schema.$async === true) {
    throw new ToolInputError(
      toolName,
      `Invalid input schema at ${inputPath}.`,
    );
  }

  const schemaToCompile = normalizeSchemaDialect(toolName, schema);
  let validate: ValidateFunction;
  try {
    validate = ajv.compile(schemaToCompile);
  } catch {
    throw new ToolInputError(
      toolName,
      `Invalid input schema at ${inputPath}.`,
    );
  }
  validators.set(schema, validate);
  return validate;
}

function normalizeSchemaDialect(
  toolName: string,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  if (!("$schema" in schema) || schema.$schema === undefined) {
    return schema;
  }

  const dialect = schema.$schema;
  if (typeof dialect !== "string" || !SUPPORTED_SCHEMA_URIS.has(dialect)) {
    throw new ToolInputError(
      toolName,
      `Tool "${toolName}" uses unsupported JSON Schema dialect "${String(dialect)}".`,
    );
  }
  if (dialect === DRAFT_07_SCHEMA_URI) {
    return schema;
  }
  return {
    ...schema,
    $schema: DRAFT_07_SCHEMA_URI,
  };
}

function validationError(
  toolName: string,
  error: ErrorObject,
  value: unknown,
  basePath: string,
): ToolInputError {
  const inputPath = pathForInstance(value, basePath, error.instancePath);
  const missingProperty = stringParameter(error, "missingProperty");
  const additionalProperty = stringParameter(error, "additionalProperty");

  switch (error.keyword) {
    case "const":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} must equal the allowed constant.`,
        inputPath,
      );
    case "enum":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} is not one of the allowed values.`,
        inputPath,
      );
    case "anyOf":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} does not match any allowed shape.`,
        inputPath,
      );
    case "oneOf":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} must match exactly one allowed shape.`,
        inputPath,
      );
    case "not":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} is disallowed.`,
        inputPath,
      );
    case "type":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} must be ${formatTypes(error.params.type)}.`,
        inputPath,
      );
    case "minLength":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} is shorter than ${numberParameter(error, "limit")} characters.`,
        inputPath,
      );
    case "maxLength":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} is longer than ${numberParameter(error, "limit")} characters.`,
        inputPath,
      );
    case "pattern":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} does not match the required pattern.`,
        inputPath,
      );
    case "minimum":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} is less than ${numberParameter(error, "limit")}.`,
        inputPath,
      );
    case "maximum":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} is greater than ${numberParameter(error, "limit")}.`,
        inputPath,
      );
    case "minItems":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} needs at least ${numberParameter(error, "limit")} items.`,
        inputPath,
      );
    case "maxItems":
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} allows at most ${numberParameter(error, "limit")} items.`,
        inputPath,
      );
    case "required":
      return new ToolInputError(
        toolName,
        `Input is missing required property "${missingProperty}" at ${inputPath}.`,
        `${inputPath}.${missingProperty}`,
      );
    case "additionalProperties":
      return new ToolInputError(
        toolName,
        `Input property "${additionalProperty}" is not allowed at ${inputPath}.`,
        `${inputPath}.${additionalProperty}`,
      );
    case "false schema":
      return new ToolInputError(
        toolName,
        `Input is not allowed at ${inputPath}.`,
        inputPath,
      );
    default:
      return new ToolInputError(
        toolName,
        `Input at ${inputPath} ${genericErrorMessage(error)}.`,
        inputPath,
      );
  }
}

function pathForInstance(
  value: unknown,
  basePath: string,
  instancePath: string,
): string {
  if (instancePath === "") {
    return basePath;
  }

  let path = basePath;
  let current = value;
  for (const encodedSegment of instancePath.slice(1).split("/")) {
    const segment = encodedSegment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current) && /^(0|[1-9]\d*)$/.test(segment)) {
      path += `[${segment}]`;
      current = current[Number(segment)];
    } else {
      path += `.${segment}`;
      current = isRecord(current) ? current[segment] : undefined;
    }
  }
  return path;
}

function formatTypes(type: unknown): string {
  return Array.isArray(type) ? type.join(" or ") : String(type);
}

function stringParameter(error: ErrorObject, name: string): string {
  const value = error.params[name];
  return typeof value === "string" ? value : "";
}

function numberParameter(error: ErrorObject, name: string): number {
  const value = error.params[name];
  return typeof value === "number" ? value : 0;
}

function genericErrorMessage(error: ErrorObject): string {
  return (error.message ?? "does not satisfy the schema").replace(/\.$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
