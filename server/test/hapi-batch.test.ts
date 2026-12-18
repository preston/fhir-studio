import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import express from 'express';
import type { Server } from 'node:http';
import { partitionBatchEntries, postFhirBatchBundle } from '../src/hapi/batch.js';

let hapi: Server;
let hapiOrigin: string;
const seen: Array<{ path: string; body: unknown }> = [];

before(async () => {
  const app = express();
  app.use(express.json({ type: '*/*' }));
  app.post('/fhir/:partition', (req, res) => {
    seen.push({ path: req.path, body: req.body });
    if (req.params.partition === 'DEFAULT') {
      res.status(422).json({
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'processing', diagnostics: 'DEFAULT partition rejected ValueSet' }],
      });
      return;
    }
    res.status(200).json({
      resourceType: 'Bundle',
      type: 'batch-response',
      entry: (req.body.entry || []).map(() => ({ response: { status: '200 OK' } })),
    });
  });
  hapi = app.listen(0, '127.0.0.1');
  await once(hapi, 'listening');
  hapiOrigin = `http://127.0.0.1:${(hapi.address() as AddressInfo).port}/fhir`;
});

after(async () => {
  if (hapi) await new Promise<void>((resolve) => hapi.close(() => resolve()));
});

test('partitionBatchEntries strips query strings before classifying resource types', () => {
  const { partitionable, nonPartitionable } = partitionBatchEntries([
    { request: { method: 'GET', url: 'ValueSet?url=http://example.org' } },
    { request: { method: 'GET', url: 'Patient?name=Example' } },
  ]);
  assert.equal(nonPartitionable.length, 1);
  assert.equal(partitionable.length, 1);
});

test('mixed transactions are rejected and mixed batch failures keep upstream status and diagnostics', async () => {
  const mixed = {
    resourceType: 'Bundle' as const,
    type: 'transaction',
    entry: [
      { resource: { resourceType: 'Patient', id: 'p1' }, request: { method: 'PUT', url: 'Patient/p1' } },
      { resource: { resourceType: 'ValueSet', id: 'vs1' }, request: { method: 'PUT', url: 'ValueSet/vs1' } },
    ],
  };
  const rejected = await postFhirBatchBundle(hapiOrigin, 'alpha', mixed);
  assert.equal(rejected.status, 400);
  assert.match(rejected.errors[0] || '', /cannot span/);

  seen.length = 0;
  const batch = await postFhirBatchBundle(hapiOrigin, 'alpha', { ...mixed, type: 'batch' });
  assert.equal(batch.status, 422);
  assert.equal(batch.failed, 1);
  assert.match(batch.errors.join(' '), /DEFAULT partition rejected ValueSet/);
  assert.equal(seen.length, 2);
});
