export const PACKAGE_NAME = '@mandate/gateway';

export * from './types.js';
export {
  createGateway,
  META_TOOL,
  MAX_EXCEPTION_REQUESTS,
  type Gateway,
  type GatewayOptions,
} from './gateway.js';
export { jsonlRevocationStore } from './revocations.js';
export { jsonlTraceSink, replayCallCounts } from './trace-sink.js';
export { autoApprover, cliApprover } from './approver.js';
