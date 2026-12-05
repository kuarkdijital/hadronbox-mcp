import { ToolInputError } from './result.js';

/** The JSON Schema subset the tool inputs use (draft 2020-12 compatible, as MCP clients expect). */
export type PropertySchema =
  | {
      readonly type: 'string';
      readonly description: string;
      readonly enum?: readonly string[];
      readonly minLength?: number;
      readonly maxLength?: number;
    }
  | {
      readonly type: 'integer';
      readonly description: string;
      readonly minimum?: number;
      readonly maximum?: number;
      readonly default?: number;
    }
  | { readonly type: 'boolean'; readonly description: string; readonly default?: boolean }
  | {
      readonly type: 'array';
      readonly description: string;
      readonly items: { readonly type: 'string'; readonly enum?: readonly string[] };
      readonly uniqueItems?: boolean;
      readonly maxItems?: number;
    };

export interface ObjectSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, PropertySchema>>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export type ToolArgs = Readonly<Record<string, unknown>>;

function checkProperty(name: string, schema: PropertySchema, value: unknown): void {
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') throw new ToolInputError(`${name} must be a string`);
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        throw new ToolInputError(
          schema.minLength === 1 ? `${name} must not be empty` : `${name} is shorter than ${schema.minLength}`,
        );
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        throw new ToolInputError(`${name} is longer than ${schema.maxLength} characters`);
      }
      if (schema.enum && !schema.enum.includes(value)) {
        throw new ToolInputError(`${name} must be one of: ${schema.enum.join(', ')}`);
      }
      return;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) throw new ToolInputError(`${name} must be an integer`);
      if (schema.minimum !== undefined && value < schema.minimum) {
        throw new ToolInputError(`${name} must be at least ${schema.minimum}`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        throw new ToolInputError(`${name} must be at most ${schema.maximum}`);
      }
      return;
    case 'boolean':
      if (typeof value !== 'boolean') throw new ToolInputError(`${name} must be true or false`);
      return;
    case 'array': {
      if (!Array.isArray(value)) throw new ToolInputError(`${name} must be an array`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        throw new ToolInputError(`${name} has more than ${schema.maxItems} items`);
      }
      for (const item of value) {
        if (typeof item !== 'string') throw new ToolInputError(`${name} must contain strings`);
        if (schema.items.enum && !schema.items.enum.includes(item)) {
          throw new ToolInputError(`${name}: "${item}" is not one of: ${schema.items.enum.join(', ')}`);
        }
      }
      if (schema.uniqueItems && new Set(value).size !== value.length) {
        throw new ToolInputError(`${name} must not repeat items`);
      }
      return;
    }
  }
}

/** Validates tool arguments against the tool's input schema (the model gets the message back as a tool error). */
export function validateArgs(schema: ObjectSchema, args: unknown): ToolArgs {
  const value = args ?? {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new ToolInputError('arguments must be an object');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(key in schema.properties)) {
      throw new ToolInputError(
        `unknown argument "${key}" (allowed: ${Object.keys(schema.properties).join(', ') || 'none'})`,
      );
    }
  }
  for (const key of schema.required) {
    if (record[key] === undefined || record[key] === null) throw new ToolInputError(`${key} is required`);
  }
  for (const [key, property] of Object.entries(schema.properties)) {
    const item = record[key];
    if (item !== undefined && item !== null) checkProperty(key, property, item);
  }
  return record;
}
