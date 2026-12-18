import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, test, type TestContext } from 'node:test';
import express from 'express';
import type { Server } from 'node:http';
import { createFhirGatewayRouter } from '../src/fhir-gateway/proxy.js';
import { jsonBodyParser } from '../src/http/json-body.js';
import { hostingErrorHandler } from '../src/hosted/routes.js';
import { getPrisma, disconnectPrisma } from '../src/db/prisma.js';
import { authorizeSmartBulkExport, isDelegatedBulkExport, isDelegatedValidateOperation } from '../src/fhir-gateway/security.js';

const savedEnv = { ...process.env };
let gateway: Server;
let hapi: Server;
let origin: string;
let hapiOrigin: string;
const seen: string[] = [];
const sandboxIds = { alpha: crypto.randomUUID(), beta: crypto.randomUUID() };

before(async () => {
  const upstream = express();
  upstream.use(express.raw({ type: '*/*', limit: '1mb' }));
  upstream.use((req, res) => {
    seen.push(`${req.method} ${req.originalUrl}`);
    res.set('X-Progress', 'accepted');
    if (req.path.includes('/Binary/')) {
      res.set('Content-Type', 'application/fhir+ndjson');
      res.send(Buffer.from('{"resourceType":"Patient","id":"p1"}\n'));
      return;
    }
    res.status(202).json({ resourceType: 'Parameters' });
  });
  hapi = upstream.listen(0, '127.0.0.1');
  await once(hapi, 'listening');
  hapiOrigin = `http://127.0.0.1:${(hapi.address() as AddressInfo).port}/fhir`;
  Object.assign(process.env, {
    FHIR_STUDIO_SERVER_DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
    FHIR_STUDIO_SERVER_UI_BASE_URL: 'https://studio.example.test',
    FHIR_STUDIO_HOSTING_ENABLED: 'false',
    FHIR_STUDIO_HAPI_R4_ENABLED: 'true',
    FHIR_STUDIO_HAPI_R4_BASE_URL: hapiOrigin,
    FHIR_STUDIO_HAPI_R4B_ENABLED: 'false',
    FHIR_STUDIO_HAPI_R5_ENABLED: 'false',
  });
  const app = express();
  app.use(jsonBodyParser());
  app.use((req, _res, next) => {
    const userId = req.get('x-test-user');
    if (userId) req.sessionAuth = {
      sub: userId, ssoRoles: [], userId, sessionId: 'test-session',
      email: null, displayName: null, isSuspended: false,
    };
    next();
  });
  app.use(createFhirGatewayRouter());
  app.use(hostingErrorHandler);
  gateway = app.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  origin = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
});

after(async () => {
  if (gateway) await new Promise<void>((resolve) => gateway.close(() => resolve()));
  if (hapi) await new Promise<void>((resolve) => hapi.close(() => resolve()));
  await disconnectPrisma();
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
});

function mockSandboxes(t: TestContext) {
  const original = getPrisma().sandbox.findUnique;
  getPrisma().sandbox.findUnique = (async ({ where }: { where: { sandboxId?: string } }) => {
    const slug = where.sandboxId as 'alpha' | 'beta' | undefined;
    if (!slug || !sandboxIds[slug]) return null;
    return {
      id: sandboxIds[slug], sandboxId: slug, fhirVersion: 'R4',
      createdByUserId: slug === 'alpha' ? 'alice' : 'bob', allowOpenAccess: false,
    };
  }) as typeof original;
  const collaborators = getPrisma().sandboxCollaborator.findUnique;
  getPrisma().sandboxCollaborator.findUnique = (async ({ where }: { where: { sandboxId_userId?: { userId?: string } } }) =>
    where.sandboxId_userId?.userId === 'viewer' ? { role: 'READ_ONLY' } : null) as typeof collaborators;
  t.after(() => {
    getPrisma().sandbox.findUnique = original;
    getPrisma().sandboxCollaborator.findUnique = collaborators;
  });
}

test('delegated validate allowlist is limited to type and instance $validate', () => {
  assert.equal(isDelegatedValidateOperation('POST', '/Patient/$validate'), true);
  assert.equal(isDelegatedValidateOperation('POST', '/Patient/p1/$validate'), true);
  assert.equal(isDelegatedValidateOperation('GET', '/Patient/$validate'), false);
  assert.equal(isDelegatedValidateOperation('POST', '/$validate'), true);
  assert.equal(isDelegatedValidateOperation('POST', '/Patient/$everything'), false);
  assert.equal(isDelegatedValidateOperation('POST', '/Patient/$expunge'), false);
  assert.equal(isDelegatedValidateOperation('POST', '/Patient/$validate-code'), false);
});

test('delegated bulk export allowlist is limited to the HAPI export operations', () => {
  assert.equal(isDelegatedBulkExport('GET', '/$export'), true);
  assert.equal(isDelegatedBulkExport('GET', '/Patient/$export'), true);
  assert.equal(isDelegatedBulkExport('GET', '/Group/group-1/$export'), true);
  assert.equal(isDelegatedBulkExport('GET', '/$export-poll-status'), true);
  assert.equal(isDelegatedBulkExport('DELETE', '/$export-poll-status'), true);
  assert.equal(isDelegatedBulkExport('POST', '/$export'), false);
  assert.equal(isDelegatedBulkExport('GET', '/Patient/$everything'), false);
  assert.equal(isDelegatedBulkExport('POST', '/$expunge'), false);
  assert.equal(isDelegatedBulkExport('GET', '/$partition-management-create-partition'), false);
});

test('the gateway delegates export operations and keeps other root operations closed', async (t) => {
  mockSandboxes(t);
  seen.length = 0;
  const request = (path: string, userId?: string, method = 'GET', body?: unknown) => fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(userId ? { 'x-test-user': userId } : {}),
      ...(body ? { 'Content-Type': 'application/fhir+json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/$export?_type=Patient')).status, 401);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/$export?_type=Patient', 'bob')).status, 401);
  assert.equal((await request('/api/sandboxes/_ALL/fhir/r4/$export', 'alice')).status, 400);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/$expunge', 'alice', 'POST')).status, 403);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/Patient/$everything', 'alice')).status, 403);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/$export', 'alice', 'POST')).status, 403);

  const started = await request('/api/sandboxes/alpha/fhir/r4/$export?_type=Patient', 'alice');
  assert.equal(started.status, 202);
  assert.equal(started.headers.get('x-progress'), 'accepted');
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/Patient/$export', 'alice')).status, 202);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/Group/group-1/$export', 'alice')).status, 202);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/$export-poll-status?_jobId=job-1', 'alice', 'DELETE')).status, 202);
  assert.ok(seen.some((entry) => entry.startsWith('GET /fhir/alpha/$export')));
  assert.ok(seen.some((entry) => entry.startsWith('GET /fhir/alpha/Patient/$export')));
  assert.ok(seen.some((entry) => entry.startsWith('GET /fhir/alpha/Group/group-1/$export')));
  assert.ok(seen.some((entry) => entry.startsWith('DELETE /fhir/alpha/$export-poll-status')));
  assert.equal(seen.some((entry) => entry.includes('$expunge') || entry.includes('$everything')), false);
});

test('Binary export files are forwarded as unmodified bytes', async (t) => {
  mockSandboxes(t);
  const response = await fetch(`${origin}/api/sandboxes/alpha/fhir/r4/Binary/export-file`, {
    headers: { 'x-test-user': 'alice' },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /ndjson/);
  assert.equal(await response.text(), '{"resourceType":"Patient","id":"p1"}\n');
});

test('the gateway delegates $validate and root batch bundles, and keeps other operations closed', async (t) => {
  mockSandboxes(t);
  const before = seen.length;
  const request = (path: string, userId?: string, method = 'GET', body?: unknown) => fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(userId ? { 'x-test-user': userId } : {}),
      ...(body ? { 'Content-Type': 'application/fhir+json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const patient = { resourceType: 'Patient', name: [{ family: 'Example' }] };
  const bundle = {
    resourceType: 'Bundle',
    type: 'transaction',
    entry: [{ resource: patient, request: { method: 'POST', url: 'Patient' } }],
  };

  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/Patient/$validate', undefined, 'POST', patient)).status, 401);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/Patient/$validate', 'alice', 'GET')).status, 403);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/Patient/$everything', 'alice')).status, 403);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/Patient/$expunge', 'alice', 'POST', patient)).status, 403);
  assert.equal(seen.length, before);

  const typeValidate = await request('/api/sandboxes/alpha/fhir/r4/Patient/$validate', 'alice', 'POST', patient);
  assert.equal(typeValidate.status, 202);
  const instanceValidate = await request('/api/sandboxes/alpha/fhir/r4/Patient/p1/$validate', 'alice', 'POST', patient);
  assert.equal(instanceValidate.status, 202);
  const systemValidate = await request('/api/sandboxes/alpha/fhir/r4/$validate', 'alice', 'POST', patient);
  assert.equal(systemValidate.status, 202);
  const rooted = await request('/api/sandboxes/alpha/fhir/r4/', 'alice', 'POST', bundle);
  assert.equal(rooted.status, 202);
  assert.ok(seen.some((entry) => entry === 'POST /fhir/alpha/Patient/$validate'));
  assert.ok(seen.some((entry) => entry === 'POST /fhir/alpha/Patient/p1/$validate'));
  assert.ok(seen.some((entry) => entry === 'POST /fhir/alpha/$validate'));
  assert.ok(seen.some((entry) => entry === 'POST /fhir/alpha' || entry === 'POST /fhir/alpha/'));
  assert.equal(seen.some((entry) => entry.includes('$everything') || entry.includes('$expunge')), false);
});

test('Subscription rest-hook endpoints must be public HTTPS URLs', async (t) => {
  mockSandboxes(t);
  const before = seen.length;
  const write = (endpoint: string) => fetch(`${origin}/api/sandboxes/alpha/fhir/r4/Subscription`, {
    method: 'POST',
    headers: { 'x-test-user': 'alice', 'Content-Type': 'application/fhir+json' },
    body: JSON.stringify({
      resourceType: 'Subscription',
      status: 'requested',
      reason: 'Admit',
      criteria: 'Encounter',
      channel: { type: 'rest-hook', endpoint },
    }),
  });
  for (const endpoint of ['http://127.0.0.1/admin', 'https://169.254.169.254/latest', 'https://service.internal/hook']) {
    assert.equal((await write(endpoint)).status, 400, endpoint);
  }
  assert.equal(seen.length, before);
  assert.equal((await fetch(`${origin}/api/sandboxes/alpha/fhir/r4/Subscription`, {
    method: 'POST',
    headers: { 'x-test-user': 'alice', 'Content-Type': 'application/fhir+json' },
    body: JSON.stringify({
      resourceType: 'Subscription',
      status: 'requested',
      topic: 'http://example.org/topic',
      endpoint: 'http://127.0.0.1/r5',
      channelType: { code: 'rest-hook' },
    }),
  })).status, 400);
  assert.equal(seen.length, before);
  assert.equal((await write('https://hooks.example.org/notify')).status, 202);
  assert.ok(seen.some((entry) => entry.startsWith('POST /fhir/alpha/Subscription')));
});

test('SMART bulk export scopes reject write-only, single-resource, and invalid _type grants', () => {
  assert.equal(authorizeSmartBulkExport('user/Observation.c', 'GET', '/$export', { _type: 'Observation' }).authorized, false);
  assert.equal(authorizeSmartBulkExport('user/Patient.r', 'GET', '/$export', { _type: 'Patient' }).authorized, true);
  assert.equal(authorizeSmartBulkExport('user/Patient.r', 'GET', '/$export', { _type: 'Observation' }).authorized, false);
  assert.equal(authorizeSmartBulkExport('user/Patient.r', 'GET', '/$export').authorized, false);
  assert.equal(authorizeSmartBulkExport('user/*.rs', 'GET', '/$export').authorized, true);
  assert.equal(authorizeSmartBulkExport('user/*.rs', 'GET', '/$export', { _type: 'Patient,not a type' }).authorized, false);
  assert.equal(authorizeSmartBulkExport('patient/Patient.r', 'GET', '/Patient/$export').authorized, false);
  assert.equal(authorizeSmartBulkExport('user/Patient.r', 'GET', '/$export-poll-status').authorized, true);
  assert.equal(authorizeSmartBulkExport('user/Observation.c', 'GET', '/$export-poll-status').authorized, false);
});

test('READ_ONLY collaborators can poll delegated export and read-only terminology, and SMART export honors scopes', async (t) => {
  mockSandboxes(t);
  const prisma = getPrisma();
  const originalSession = prisma.smartAuthSession.findFirst;
  const originalApp = prisma.application.findUnique;
  let smartScope = 'user/Patient.r';
  prisma.smartAuthSession.findFirst = (async () => ({
    id: 'smart-session', clientId: 'external-app', scope: smartScope,
    sandboxRowId: sandboxIds.alpha, patientFhirId: 'p1', tokenExpiresAt: new Date(Date.now() + 3600000),
  })) as typeof originalSession;
  prisma.application.findUnique = (async () => ({ clientId: 'external-app', hostedApplication: null })) as typeof originalApp;
  t.after(() => {
    prisma.smartAuthSession.findFirst = originalSession;
    prisma.application.findUnique = originalApp;
  });

  const request = (path: string, init: RequestInit = {}) => fetch(`${origin}${path}`, init);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/$export?_type=Patient', { headers: { 'x-test-user': 'viewer' } })).status, 202);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/ValueSet/$expand?url=http://example.org', { headers: { 'x-test-user': 'viewer' } })).status, 202);
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/Patient', {
    method: 'POST',
    headers: { 'x-test-user': 'viewer', 'Content-Type': 'application/fhir+json' },
    body: JSON.stringify({ resourceType: 'Patient' }),
  })).status, 403);

  smartScope = 'user/Observation.c';
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/$export?_type=Observation', {
    headers: { authorization: 'Bearer smart-token' },
  })).status, 403);
  smartScope = 'user/Patient.r';
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/$export?_type=Patient', {
    headers: { authorization: 'Bearer smart-token' },
  })).status, 202);
  smartScope = 'user/*.rs';
  assert.equal((await request('/api/sandboxes/alpha/fhir/r4/$export', {
    headers: { authorization: 'Bearer smart-token' },
  })).status, 202);
});

test('Subscription PATCH, IPv6 loopback, nested bundles, and disallowed bundle operations are rejected', async (t) => {
  mockSandboxes(t);
  const before = seen.length;
  const post = (path: string, body: unknown, method = 'POST') => fetch(`${origin}${path}`, {
    method,
    headers: { 'x-test-user': 'alice', 'Content-Type': 'application/fhir+json' },
    body: JSON.stringify(body),
  });
  assert.equal((await post('/api/sandboxes/alpha/fhir/r4/Subscription/sub-1', {
    resourceType: 'Parameters',
    parameter: [{ name: 'operation', part: [{ name: 'path', valueString: 'Subscription.channel.endpoint' }] }],
  }, 'PATCH')).status, 400);
  assert.equal((await post('/api/sandboxes/alpha/fhir/r4/Subscription', {
    resourceType: 'Subscription',
    status: 'requested',
    reason: 'Admit',
    criteria: 'Encounter',
    channel: { type: 'rest-hook', endpoint: 'https://[::1]/hook' },
  })).status, 400);
  assert.equal((await post('/api/sandboxes/alpha/fhir/r4/', {
    resourceType: 'Bundle',
    type: 'transaction',
    entry: [{
      request: { method: 'POST', url: 'Bundle' },
      resource: {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [{
          request: { method: 'POST', url: 'Subscription' },
          resource: {
            resourceType: 'Subscription',
            status: 'requested',
            reason: 'Nested',
            criteria: 'Patient',
            channel: { type: 'rest-hook', endpoint: 'https://127.0.0.1/hook' },
          },
        }],
      },
    }],
  })).status, 400);
  assert.equal((await post('/api/sandboxes/alpha/fhir/r4/', {
    resourceType: 'Bundle',
    type: 'batch',
    entry: [{ request: { method: 'GET', url: 'Patient/p1/$everything' } }],
  })).status, 400);
  assert.equal((await post('/api/sandboxes/alpha/fhir/r4/Library/lib-1/$evaluate', {
    resourceType: 'Parameters',
    parameter: [],
  })).status, 403);
  assert.equal(seen.length, before);
});
