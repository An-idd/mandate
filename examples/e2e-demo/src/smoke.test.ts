import { expect, test } from 'vitest';
import { PACKAGE_NAME } from './index.js';

test('@mandate/example-e2e smoke', () => {
  expect(PACKAGE_NAME).toBe('@mandate/example-e2e');
});
