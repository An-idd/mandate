import { expect, test } from 'vitest';
import { PACKAGE_NAME } from './index.js';

test('@mandate/gateway smoke', () => {
  expect(PACKAGE_NAME).toBe('@mandate/gateway');
});
