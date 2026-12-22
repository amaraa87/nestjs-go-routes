// Keep in step with segment in internal/gen/gen.go.
const HANDLER_ID = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

// Keep in step with supported in internal/gen/gen.go. GET handlers answer HEAD too.
export const GO_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type GoMethod = (typeof GO_METHODS)[number];

export function assertHandlerId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !HANDLER_ID.test(id)) {
    throw new Error(
      `Invalid Go handler ID ${JSON.stringify(id)}. Use the folder below your Go routes ` +
        `directory, for example "reports/export" (lowercase letters, digits, "-", "_" and "/").`,
    );
  }
}

/** The key used in the Go dispatch table and in the readiness manifest. */
export const handlerKey = (method: string, id: string): string => `${method} ${id}`;
