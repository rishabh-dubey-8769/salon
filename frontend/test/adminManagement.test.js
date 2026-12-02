import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeAdminManagementRecords } from '../src/adminManagement.js';

test('fresh admin customer records override stale cached records', () => {
  const fresh = [{ id: 'customer-1', isActive: false }];
  const cached = [
    { id: 'customer-1', isActive: true },
    { id: 'customer-2', isActive: true },
  ];

  assert.deepEqual(mergeAdminManagementRecords(fresh, cached), [
    fresh[0],
    cached[1],
  ]);
});
