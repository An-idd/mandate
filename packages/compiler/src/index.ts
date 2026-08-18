export const PACKAGE_NAME = '@mandate/compiler';

export { policySchema, parsePolicy, type Policy } from './policy.js';
export {
  compile,
  META_TOOL,
  type CompileOutput,
  type Grant,
  type Denial,
  type VerifierSpec,
} from './compile.js';
