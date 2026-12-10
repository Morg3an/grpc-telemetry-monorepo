/**
 * Validation for POST /api/metrics/calculate.
 *
 * Pure function: takes the parsed JSON body and limits, returns either the
 * normalised request or a client-facing error message.
 */

export const METRIC_ID_MAX_LENGTH = 128;
export const METADATA_MAX_KEYS = 32;
export const METADATA_KEY_MAX_LENGTH = 64;
export const METADATA_VALUE_MAX_LENGTH = 256;
export const DEFAULT_METRIC_ID = 'telemetry_metric';

const METADATA_KEY_PATTERN = /^[A-Za-z0-9_.-]+$/;
// C0 controls, DEL and C1 controls: these would let a client forge log lines.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

export interface ValidatedMetricsRequest {
  metricId: string;
  dataPoints: number[];
  metadata: Record<string, string>;
}

export type ValidationResult =
  | { ok: true; value: ValidatedMetricsRequest }
  | { ok: false; error: string };

const fail = (error: string): ValidationResult => ({ ok: false, error });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateMetricsRequest(
  body: unknown,
  limits: { maxDataPoints: number }
): ValidationResult {
  if (!isPlainObject(body)) {
    return fail('Request body must be a JSON object.');
  }

  // metricId (camelCase or snake_case; empty or missing uses the default)
  const rawId = body.metricId ?? body.metric_id;
  let metricId = DEFAULT_METRIC_ID;
  if (rawId !== undefined && rawId !== null && rawId !== '') {
    if (typeof rawId !== 'string') {
      return fail("Field 'metricId' must be a string.");
    }
    if (rawId.length > METRIC_ID_MAX_LENGTH) {
      return fail(`Field 'metricId' must be at most ${METRIC_ID_MAX_LENGTH} characters.`);
    }
    if (CONTROL_CHARS.test(rawId)) {
      return fail("Field 'metricId' must not contain control characters.");
    }
    metricId = rawId;
  }

  // dataPoints (also accepts data_points or data)
  const rawPoints = body.dataPoints ?? body.data_points ?? body.data;
  if (!Array.isArray(rawPoints)) {
    return fail("Field 'dataPoints' (or 'data') must be an array of numeric values.");
  }
  if (rawPoints.length > limits.maxDataPoints) {
    return fail(
      `Field 'dataPoints' must contain at most ${limits.maxDataPoints} values ` +
        `(got ${rawPoints.length}).`
    );
  }
  for (let i = 0; i < rawPoints.length; i++) {
    const val = rawPoints[i];
    if (typeof val !== 'number') {
      return fail(`Invalid numeric value at index ${i}: expected a number.`);
    }
    if (!Number.isFinite(val)) {
      return fail(`Value at index ${i} must be a finite number.`);
    }
  }
  const dataPoints = rawPoints as number[];

  // metadata: optional flat object of string -> string
  const rawMeta = body.metadata;
  const metadata: Record<string, string> = {};
  if (rawMeta !== undefined && rawMeta !== null) {
    if (!isPlainObject(rawMeta)) {
      return fail("Field 'metadata' must be an object of string keys to string values.");
    }
    const entries = Object.entries(rawMeta);
    if (entries.length > METADATA_MAX_KEYS) {
      return fail(`Field 'metadata' must have at most ${METADATA_MAX_KEYS} keys.`);
    }
    for (const [key, value] of entries) {
      if (key.length > METADATA_KEY_MAX_LENGTH || !METADATA_KEY_PATTERN.test(key)) {
        return fail(
          `Metadata key '${key.slice(0, METADATA_KEY_MAX_LENGTH)}' is invalid: use at most ` +
            `${METADATA_KEY_MAX_LENGTH} characters from A-Z, a-z, 0-9, '_', '.', '-'.`
        );
      }
      if (typeof value !== 'string') {
        return fail(`Field 'metadata.${key}' must be a string.`);
      }
      if (value.length > METADATA_VALUE_MAX_LENGTH) {
        return fail(
          `Field 'metadata.${key}' must be at most ${METADATA_VALUE_MAX_LENGTH} characters.`
        );
      }
      if (CONTROL_CHARS.test(value)) {
        return fail(`Field 'metadata.${key}' must not contain control characters.`);
      }
      // defineProperty so a key like "__proto__" stays a plain own property.
      Object.defineProperty(metadata, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }

  return { ok: true, value: { metricId, dataPoints, metadata } };
}
