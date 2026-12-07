/**
 * SchoolManSys - application error taxonomy (Document 04 §16 error envelope).
 *
 * Every error carries a stable machine `code` for the API envelope
 * { error: { code, message, fieldErrors? } } and an HTTP status for route
 * handlers. Framework-agnostic: no Next.js imports here.
 */

export interface FieldError {
  field: string;
  message: string;
}

export class AppError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly fieldErrors?: FieldError[];

  constructor(code: string, message: string, httpStatus: number, fieldErrors?: FieldError[]) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.httpStatus = httpStatus;
    this.fieldErrors = fieldErrors;
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Authentication required") {
    super("UNAUTHENTICATED", message, 401);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "You do not have permission to perform this action", code = "PERMISSION_DENIED") {
    super(code, message, 403);
  }
}

/** Attempt to touch another tenant's data. Always logged server-side. */
export class CrossTenantAccessError extends ForbiddenError {
  constructor() {
    super("Requested resource belongs to a different school", "CROSS_TENANT_BLOCKED");
  }
}

export class NotFoundError extends AppError {
  constructor(entity: string) {
    super("NOT_FOUND", `${entity} not found`, 404);
  }
}

export class ValidationError extends AppError {
  constructor(fieldErrors: FieldError[], message = "Validation failed") {
    super("VALIDATION_FAILED", message, 422, fieldErrors);
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super("CONFLICT", message, 409);
  }
}

export class MembershipInactiveError extends ForbiddenError {
  constructor(status: string) {
    super(`Your school membership is ${status.toLowerCase()}`, "MEMBERSHIP_INACTIVE");
  }
}

/** Map any error to the API envelope used by every route handler. */
export function toErrorEnvelope(err: unknown): {
  status: number;
  body: { error: { code: string; message: string; fieldErrors?: FieldError[] } };
} {
  if (err instanceof AppError) {
    return {
      status: err.httpStatus,
      body: { error: { code: err.code, message: err.message, ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}) } },
    };
  }
  // Unknown errors never leak internals to the client.
  return { status: 500, body: { error: { code: "INTERNAL", message: "Unexpected server error" } } };
}
