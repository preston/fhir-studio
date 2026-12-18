import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, test, type TestContext } from 'node:test';
import express from 'express';
import type { Server } from 'node:http';
import { createJobsRouter } from '../src/jobs/routes.js';
import { hostingErrorHandler } from '../src/hosted/routes.js';
import { getPrisma, disconnectPrisma } from '../src/db/prisma.js';
import { createDefaultEffectivePermissions } from '@fhir-studio/core';

const savedEnv = { ...process.env };
let server: Server;
let origin: string;
const jobId = '11111111-1111-4111-8111-111111111111';
const sandboxRowId = '22222222-2222-4222-8222-222222222222';

before(async () => {
  Object.assign(process.env, {
    FHIR_STUDIO_SERVER_DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
    FHIR_STUDIO_HOSTING_ENABLED: 'false',
  });
  const app = express();
  app.use((req, _res, next) => {
    const userId = req.get('x-test-user');
    if (userId) {
      req.sessionAuth = {
        sub: userId, ssoRoles: [], userId, sessionId: 'test-session',
        email: `${userId}@example.test`, displayName: userId, isSuspended: false,
      };
      req.effectivePermissions = {
        ...createDefaultEffectivePermissions(),
        global_manage: userId === 'admin',
      };
    }
    next();
  });
  app.use(createJobsRouter());
  app.use(hostingErrorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await disconnectPrisma();
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
});

function mockJob(t: TestContext, job: Record<string, unknown> | null, sandbox?: Record<string, unknown> | null) {
  const prisma = getPrisma();
  const originalJob = prisma.job.findUnique;
  const originalSandbox = prisma.sandbox.findUnique;
  prisma.job.findUnique = (async () => job) as typeof originalJob;
  prisma.sandbox.findUnique = (async () => sandbox ?? null) as typeof originalSandbox;
  t.after(() => {
    prisma.job.findUnique = originalJob;
    prisma.sandbox.findUnique = originalSandbox;
  });
}

const seedJob = {
  id: jobId,
  name: 'Seed sandbox',
  jobType: 'SANDBOX_DATA_SEED',
  status: 'completed',
  createdByUserId: 'alice',
  sandboxId: sandboxRowId,
  sandbox: { id: sandboxRowId, sandboxId: 'alpha', name: 'Alpha', fhirVersion: 'R4' },
  createdByUser: { id: 'alice', email: 'alice@example.test', displayName: 'Alice' },
};

test('GET /api/jobs/:id requires a session and scopes access to creator, sandbox members, or admin', async (t) => {
  mockJob(t, seedJob, {
    id: sandboxRowId,
    createdByUserId: 'alice',
    collaborators: [{ userId: 'carol' }],
  });

  assert.equal((await fetch(`${origin}/api/jobs/${jobId}`)).status, 401);

  const creator = await fetch(`${origin}/api/jobs/${jobId}`, { headers: { 'x-test-user': 'alice' } });
  assert.equal(creator.status, 200);
  const creatorBody = await creator.json() as { job: { createdByUser?: { email?: string } } };
  assert.equal(creatorBody.job.createdByUser?.email, undefined);

  const collaborator = await fetch(`${origin}/api/jobs/${jobId}`, { headers: { 'x-test-user': 'carol' } });
  assert.equal(collaborator.status, 200);

  const stranger = await fetch(`${origin}/api/jobs/${jobId}`, { headers: { 'x-test-user': 'bob' } });
  assert.equal(stranger.status, 403);

  const admin = await fetch(`${origin}/api/jobs/${jobId}`, { headers: { 'x-test-user': 'admin' } });
  assert.equal(admin.status, 200);
  const adminBody = await admin.json() as { job: { createdByUser?: { email?: string } } };
  assert.equal(adminBody.job.createdByUser?.email, 'alice@example.test');
});

test('GET /api/jobs/:id hides missing jobs and hosted jobs from non-admins', async (t) => {
  mockJob(t, null);
  assert.equal((await fetch(`${origin}/api/jobs/${jobId}`, { headers: { 'x-test-user': 'alice' } })).status, 404);

  mockJob(t, {
    ...seedJob,
    jobType: 'HOSTED_RECONCILE_ALL',
    createdByUserId: 'alice',
  });
  assert.equal((await fetch(`${origin}/api/jobs/${jobId}`, { headers: { 'x-test-user': 'alice' } })).status, 403);
  const admin = await fetch(`${origin}/api/jobs/${jobId}`, { headers: { 'x-test-user': 'admin' } });
  assert.equal(admin.status, 200);
});
