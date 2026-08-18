export const PACKAGE_NAME = '@mandate/core';

export * from './types.js';
export { canonicalize } from './canonicalize.js';
export { checkCaveats, parseCaveat, type CaveatParseFailure } from './caveats.js';
export { mint, verify, attenuate, type MintParams } from './token.js';
export {
  TRACE_EVENT_KINDS,
  traceEventSchema,
  serializeEvent,
  parseEvent,
  type TraceEvent,
  type TraceEventBody,
} from './trace.js';
