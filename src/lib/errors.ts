export type ErrorCode =
  | "BAD_REQUEST"
  | "NOT_FOUND"
  | "NOT_PENDING"
  | "NOT_APPLIED"
  | "EXPIRED"
  | "BALANCE_CHANGED"
  | "CUSTOMER_GONE"
  | "NAME_TAKEN"
  | "ALREADY_CHANGED"
  | "NOT_EDITABLE"
  | "RATE_LIMITED"
  | "MODEL_UNAVAILABLE"
  | "DATABASE_UNAVAILABLE";

const MESSAGES: Record<ErrorCode, [status: number, message: string]> = {
  BAD_REQUEST: [400, "That request wasn't valid."],
  NOT_FOUND: [404, "I can't find those entries any more."],
  NOT_PENDING: [409, "Those entries were already cancelled or replaced."],
  NOT_APPLIED: [409, "Those entries were never saved, so there is nothing to undo."],
  EXPIRED: [409, "Those entries are over an hour old. Please send them again."],
  BALANCE_CHANGED: [409, "The balance changed since I showed you this. Please send it again."],
  CUSTOMER_GONE: [409, "That customer is no longer in the ledger. Nothing was saved."],
  NAME_TAKEN: [409, "There is already a customer with that name. Nothing was changed."],
  ALREADY_CHANGED: [409, "Those saved entries were already undone or changed. Nothing was saved."],
  NOT_EDITABLE: [409, "Those entries can't be changed. Press Undo, then send the right ones."],
  RATE_LIMITED: [429, "Too many requests. Please wait a little and try again."],
  MODEL_UNAVAILABLE: [503, "The assistant isn't responding right now. Nothing was saved."],
  DATABASE_UNAVAILABLE: [503, "I can't reach the ledger right now. Please try again."],
};

/** An expected failure. `message` is safe to show; `cause` is for the logs. */
export class AppError extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    options?: { cause?: unknown; message?: string }
  ) {
    super(options?.message ?? MESSAGES[code][1], { cause: options?.cause });
    this.name = "AppError";
    this.status = MESSAGES[code][0];
  }
}

/** Turns a database error into an AppError, using the KHAATA_ codes in the SQL. */
export function fromDatabase(error: { message: string }): AppError {
  const code = error.message.match(/KHAATA_([A-Z_]+)/)?.[1];
  return new AppError(
    code && code in MESSAGES ? (code as ErrorCode) : "DATABASE_UNAVAILABLE",
    { cause: error }
  );
}
