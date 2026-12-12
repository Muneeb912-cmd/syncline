import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStorage } from '@syncline/core';
import { storageContract } from '../../../test/support/storage-contract.mjs';

storageContract('memoryStorage', memoryStorage);

test('memoryStorage: transaction before open() is rejected', async () => {
  await assert.rejects(memoryStorage().transaction(async () => {}), /open\(\) first/);
});
