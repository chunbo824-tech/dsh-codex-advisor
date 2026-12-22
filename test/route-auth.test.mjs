import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionRejection } from '../index.js';

const ctxWith = (connection) => ({ get(name) { return name === 'connection' ? connection : undefined; } });
const request = { method: 'GET', url: '/plugins/dsh-codex-advisor/snapshot?session_id=s1', headers: {}, socket: {} };

test('Advisor routes fail closed without an admitting DSH connection', () => {
  assert.equal(connectionRejection(ctxWith(undefined), request), 503);
  assert.equal(connectionRejection(ctxWith({}), request), 503);
});

test('Advisor routes require an admitted owner principal, not a desktop process shape', () => {
  const owner = ctxWith({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) });
  assert.equal(connectionRejection(owner, request), null);
  const rejected = ctxWith({ admit: () => ({ rejection: 403 }) });
  assert.equal(connectionRejection(rejected, request), 403);
  const other = ctxWith({ admit: () => ({ peer: { principal: { kind: 'guest' } } }) });
  assert.equal(connectionRejection(other, request), 401);
  const throwing = ctxWith({ admit: () => { throw new Error('bad credential'); } });
  assert.equal(connectionRejection(throwing, request), 401);
});
