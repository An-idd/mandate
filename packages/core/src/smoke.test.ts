import { expect, test } from 'vitest';
import { PACKAGE_NAME } from './index.js';

test('@mandate/core smoke', () => {
  expect(PACKAGE_NAME).toBe('@mandate/core');
});
