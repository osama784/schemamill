/* eslint-disable no-undef, @typescript-eslint/no-require-imports */
const { appendFileSync } = require('node:fs');
const fsPromises = require('node:fs/promises');

/** Appends one operation name to the caller-chosen trace file. */
function record(operation) {
  const trace = process.env.SCHEMAMILL_SPY_TRACE;
  if (trace !== undefined) appendFileSync(trace, `${operation}\n`);
}

/** Throws a code-bearing error when the caller injects a failure for `operation`. */
function injectedFailure(operation) {
  const code = process.env[`SCHEMAMILL_SPY_FAIL_${operation.toUpperCase()}`];
  if (code === undefined) return;
  const error = new Error(`schemamill spy: ${operation} failed`);
  error.code = code;
  throw error;
}

/** Records and optionally fails one call, then delegates to the original promise API. */
function wrap(operation, original) {
  return async function spy(...args) {
    record(operation);
    injectedFailure(operation);
    return original(...args);
  };
}

fsPromises.link = wrap('link', fsPromises.link);
fsPromises.rename = wrap('rename', fsPromises.rename);
fsPromises.unlink = wrap('unlink', fsPromises.unlink);
