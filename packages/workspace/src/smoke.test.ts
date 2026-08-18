import { expect, test } from 'vitest';
import { PACKAGE_NAME } from './index.js';

test('@mandate/workspace smoke', () => {
  expect(PACKAGE_NAME).toBe('@mandate/workspace');
});
