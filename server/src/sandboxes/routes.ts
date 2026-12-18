// Author: Preston Lee

import express, { type Request, type Response, type Router } from 'express';
import { getPrisma } from '../db/prisma.js';
import {
  assertFhirReleaseEnabled,
  enabledFhirVersionWhere,
  isFhirReleaseEnabled,
  loadHapiConfig,
  HapiPartitionClient,
} from '../hapi/partition_client.js';
import { requirePermission } from '../authorization/requirePermission.js';
import { hasPermission } from '../authorization/permissions.js';
import { JobService } from '../jobs/service.js';

import { routeParam } from '../http/routeParam.js';
import { sandboxAccess, HostingError } from '../hosted/access.js';

const SEED_JOB_SELECT = {
  id: true,
  status: true,
  progress: true,
  stage: true,
  error: true,
  createdAt: true,
  completedAt: true,
} as const;

const latestSeedJob = {
  where: { jobType: 'SANDBOX_DATA_SEED' },
  orderBy: { createdAt: 'desc' as const },
  take: 1,
  select: SEED_JOB_SELECT,
};

interface SeedJobRow {
  id: string;
  status: string;
  progress: number;
  stage: string | null;
  error: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

function canViewSeedJob(
  sandbox: { createdByUserId: string; collaborators?: Array<{ userId: string }> },
  userId: string | undefined,
  isGlobalAdmin: boolean,
): boolean {
  if (!userId) return false;
  if (isGlobalAdmin) return true;
  if (sandbox.createdByUserId === userId) return true;
  return !!sandbox.collaborators?.some((collaborator) => collaborator.userId === userId);
}

function withSeedJob<T extends {
  createdByUserId: string;
  collaborators?: Array<{ userId: string }>;
  jobs?: SeedJobRow[];
}>(sandbox: T, userId: string | undefined, isGlobalAdmin: boolean) {
  const { jobs, ...rest } = sandbox;
  if (!canViewSeedJob(sandbox, userId, isGlobalAdmin)) return rest;
  return { ...rest, seedJob: jobs?.[0] ?? null };
}

const RESERVED_SLUGS = new Set([
  'check-availability',
  'access',
  'default',
  'system',
  'admin',
  'api',
  'fhir',
  'undefined',
  'null',
  'new',
  'create',
  'search',
]);

export function sanitizeSlug(input: string): string {
  return String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function createSandboxesRouter(): Router {
  const router = express.Router();
  const prisma = getPrisma();
  const hapiClient = new HapiPartitionClient();

  // 1. GET /api/sandboxes (List accessible sandboxes)
  router.get('/api/sandboxes', async (req: Request, res: Response): Promise<void> => {
    const userId = req.sessionAuth?.userId;
    const isGlobalAdmin = hasPermission(req.effectivePermissions, 'global_manage');
    const enabledVersionFilter = enabledFhirVersionWhere();

    if (isGlobalAdmin) {
      const allSandboxes = await prisma.sandbox.findMany({
        where: enabledVersionFilter,
        include: {
          createdByUser: {
            select: { id: true, email: true, displayName: true },
          },
          collaborators: {
            include: { user: { select: { id: true, email: true, displayName: true } } },
          },
          _count: {
            select: { applications: true, launchScenarios: true, personas: true },
          },
          jobs: latestSeedJob,
        },
        orderBy: { updatedAt: 'desc' },
      });
      res.json({ sandboxes: allSandboxes.map((sandbox) => withSeedJob(sandbox, userId, true)) });
      return;
    }

    if (!userId) {
      // Unauthenticated / public list: only public sandboxes on enabled FHIR releases
      const publicSandboxes = await prisma.sandbox.findMany({
        where: { visibility: 'PUBLIC', ...enabledVersionFilter },
        include: {
          createdByUser: { select: { id: true, email: true, displayName: true } },
          _count: { select: { applications: true, launchScenarios: true, personas: true } },
        },
        orderBy: { updatedAt: 'desc' },
      });
      res.json({ sandboxes: publicSandboxes.map((sandbox) => withSeedJob(sandbox, undefined, false)) });
      return;
    }

    const sandboxes = await prisma.sandbox.findMany({
      where: {
        AND: [
          enabledVersionFilter,
          {
            OR: [
              { createdByUserId: userId },
              { collaborators: { some: { userId } } },
              { visibility: 'PUBLIC' },
            ],
          },
        ],
      },
      include: {
        createdByUser: {
          select: { id: true, email: true, displayName: true },
        },
        collaborators: {
          include: { user: { select: { id: true, email: true, displayName: true } } },
        },
        _count: {
          select: { applications: true, launchScenarios: true, personas: true },
        },
        jobs: latestSeedJob,
      },
      orderBy: { updatedAt: 'desc' },
    });

    res.json({ sandboxes: sandboxes.map((sandbox) => withSeedJob(sandbox, userId, false)) });
  });

  // 1b. GET /api/sandboxes/check-availability (Check if sandboxId slug is available)
  router.get('/api/sandboxes/check-availability', async (req: Request, res: Response): Promise<void> => {
    const raw = String(req.query.slug || req.query.sandboxId || '');
    const cleanSlug = sanitizeSlug(raw);

    if (!cleanSlug) {
      res.json({
        available: false,
        slug: cleanSlug,
        reason: 'Sandbox ID cannot be empty.',
      });
      return;
    }

    if (cleanSlug.length < 2) {
      res.json({
        available: false,
        slug: cleanSlug,
        reason: 'Sandbox ID must be at least 2 characters long.',
      });
      return;
    }

    if (raw.trim().toLowerCase() === '_all' || RESERVED_SLUGS.has(cleanSlug)) {
      res.json({
        available: false,
        slug: cleanSlug,
        reason: `'${cleanSlug}' is a reserved system identifier.`,
      });
      return;
    }

    const existing = await prisma.sandbox.findUnique({
      where: { sandboxId: cleanSlug },
      select: { id: true, sandboxId: true },
    });

    if (existing) {
      res.json({
        available: false,
        slug: cleanSlug,
        reason: `Sandbox ID '${cleanSlug}' is already in use.`,
      });
      return;
    }

    res.json({
      available: true,
      slug: cleanSlug,
    });
  });

  // 2. GET /api/sandboxes/:sandboxId (Sandbox details)
  router.get('/api/sandboxes/:sandboxId', async (req: Request, res: Response): Promise<void> => {
    const sandboxId = routeParam(req.params.sandboxId);
    await sandboxAccess(req.sessionAuth?.userId, sandboxId, false, req.effectivePermissions?.global_manage);
    const sandbox = await prisma.sandbox.findUnique({
      where: { sandboxId },
      include: {
        createdByUser: {
          select: { id: true, email: true, displayName: true },
        },
        collaborators: {
          include: {
            user: {
              select: { id: true, email: true, displayName: true },
            },
          },
        },
        applications: true,
        launchScenarios: true,
        personas: true,
        cdsEndpoints: true,
        jobs: latestSeedJob,
      },
    });

    if (!sandbox || !isFhirReleaseEnabled(sandbox.fhirVersion)) {
      res.status(404).json({ error: `Sandbox '${sandboxId}' not found.` });
      return;
    }

    // Record last UI access time asynchronously without blocking response
    prisma.sandbox
      .update({
        where: { id: sandbox.id },
        data: { lastAccessedAt: new Date() },
      })
      .catch(() => {});

    const isGlobalAdmin = hasPermission(req.effectivePermissions, 'global_manage');
    res.json({
      sandbox: withSeedJob(
        { ...sandbox, applications: sandbox.applications.map(({ clientSecret: _secret, ...app }) => app) },
        req.sessionAuth?.userId,
        isGlobalAdmin,
      ),
    });
  });

  // 2a. GET /api/sandboxes/:sandboxId/seed-job (Latest synthetic seed job for members)
  router.get('/api/sandboxes/:sandboxId/seed-job', async (req: Request, res: Response): Promise<void> => {
    if (!req.sessionAuth?.userId) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const sandboxId = routeParam(req.params.sandboxId);
    const sandbox = await prisma.sandbox.findUnique({
      where: { sandboxId },
      include: {
        collaborators: { select: { userId: true } },
        jobs: latestSeedJob,
      },
    });
    if (!sandbox || !isFhirReleaseEnabled(sandbox.fhirVersion)) {
      res.status(404).json({ error: `Sandbox '${sandboxId}' not found.` });
      return;
    }
    const isGlobalAdmin = hasPermission(req.effectivePermissions, 'global_manage');
    if (!canViewSeedJob(sandbox, req.sessionAuth.userId, isGlobalAdmin)) {
      res.status(403).json({ error: 'Sandbox access denied.' });
      return;
    }
    res.json({ seedJob: sandbox.jobs[0] ?? null });
  });

  // 2a. POST /api/sandboxes/:sandboxId/seed (Owner/manager retry or seed an existing sandbox)
  router.post('/api/sandboxes/:sandboxId/seed', async (req: Request, res: Response): Promise<void> => {
    if (!req.sessionAuth?.userId) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const sandboxId = routeParam(req.params.sandboxId);
    const sandbox = await sandboxAccess(
      req.sessionAuth.userId,
      sandboxId,
      true,
      req.effectivePermissions?.global_manage,
    );
    const active = await prisma.job.findFirst({
      where: {
        sandboxId: sandbox.id,
        jobType: 'SANDBOX_DATA_SEED',
        status: { in: ['queued', 'in_progress'] },
      },
      select: { id: true },
    });
    if (active) {
      res.status(409).json({ error: 'A synthetic data seed job is already running for this sandbox.' });
      return;
    }
    const jobService = new JobService(prisma);
    const job = await jobService.enqueueJob(
      {
        name: `Synthetic data seeding for '${sandbox.name}'`,
        jobType: 'SANDBOX_DATA_SEED',
        sandboxId: sandbox.id,
        input: { sandboxId: sandbox.sandboxId },
      },
      req.sessionAuth.userId,
    );
    res.status(202).json({
      seedJob: {
        id: job.id,
        status: job.status,
        progress: job.progress,
        stage: job.stage,
        error: job.error,
        createdAt: job.createdAt,
        completedAt: job.completedAt,
      },
    });
  });

  // 2b. POST /api/sandboxes/:sandboxId/access (Explicit UI access tracking)
  router.post('/api/sandboxes/:sandboxId/access', async (req: Request, res: Response): Promise<void> => {
    const sandboxId = routeParam(req.params.sandboxId);
    const sandbox = await prisma.sandbox.findUnique({
      where: { sandboxId },
      select: { id: true, fhirVersion: true },
    });
    if (!sandbox || !isFhirReleaseEnabled(sandbox.fhirVersion)) {
      res.status(404).json({ error: `Sandbox '${sandboxId}' not found.` });
      return;
    }
    await prisma.sandbox.update({
      where: { id: sandbox.id },
      data: { lastAccessedAt: new Date() },
    });
    res.json({ message: 'Access recorded.' });
  });

  // 3. POST /api/sandboxes (Create new Sandbox)
  router.post(
    '/api/sandboxes',
    requirePermission('sandboxes_create'),
    async (req: Request, res: Response): Promise<void> => {
      const {
        sandboxId,
        name,
        description,
        fhirVersion,
        allowOpenAccess = false,
        visibility = 'PRIVATE',
        seedData = false,
      } = req.body;

      if (!sandboxId || !name) {
        res.status(400).json({ error: 'sandboxId and name are required.' });
        return;
      }

      const cleanSlug = sanitizeSlug(sandboxId);
      if (!cleanSlug || cleanSlug.length < 2) {
        res.status(400).json({ error: 'Sandbox ID must be at least 2 characters and contain valid URL characters.' });
        return;
      }

      if (String(sandboxId).trim().toLowerCase() === '_all' || RESERVED_SLUGS.has(cleanSlug)) {
        res.status(400).json({ error: `'${cleanSlug}' is a reserved system identifier.` });
        return;
      }

      const existing = await prisma.sandbox.findUnique({
        where: { sandboxId: cleanSlug },
      });

      if (existing) {
        res.status(409).json({ error: `Sandbox with ID '${cleanSlug}' already exists.` });
        return;
      }

      const defaultRelease = loadHapiConfig().enabledReleases[0];
      let normalizedVersion;
      try {
        normalizedVersion = assertFhirReleaseEnabled(fhirVersion || defaultRelease);
      } catch (err: any) {
        res.status(400).json({ error: err?.message || 'Invalid FHIR version.' });
        return;
      }

      const partitionId = await HapiPartitionClient.allocateNextPartitionId(prisma);
      // Create partition dynamically in HAPI JPA v8.10
      await hapiClient.createPartition(
        normalizedVersion,
        partitionId,
        cleanSlug,
        description || name,
      );

      const created = await prisma.sandbox.create({
        data: {
          sandboxId: cleanSlug,
          name,
          description: description || null,
          fhirVersion: normalizedVersion,
          partitionId,
          allowOpenAccess: Boolean(allowOpenAccess),
          visibility: visibility === 'PUBLIC' ? 'PUBLIC' : 'PRIVATE',
          createdByUserId: req.sessionAuth!.userId,
        },
      });

      // If requested, asynchronously seed 4 diverse Synthea patient bundles
      let seedJob: SeedJobRow | null = null;
      if (Boolean(seedData)) {
        const jobService = new JobService(prisma);
        const job = await jobService.enqueueJob(
          {
            name: `Initial Data Seeding for '${created.name}'`,
            jobType: 'SANDBOX_DATA_SEED',
            sandboxId: created.id,
            input: { sandboxId: created.sandboxId },
          },
          req.sessionAuth!.userId,
        );
        seedJob = {
          id: job.id,
          status: job.status,
          progress: job.progress,
          stage: job.stage,
          error: job.error,
          createdAt: job.createdAt,
          completedAt: job.completedAt,
        };
      }

      res.status(201).json({ sandbox: created, seedJob });
    },
  );

  // 4. PUT /api/sandboxes/:sandboxId (Update sandbox settings)
  router.put('/api/sandboxes/:sandboxId', async (req: Request, res: Response): Promise<void> => {
    const sandboxId = routeParam(req.params.sandboxId);
    const { name, description, allowOpenAccess, visibility } = req.body;

    const sandbox = await prisma.sandbox.findUnique({
      where: { sandboxId },
      include: { collaborators: true },
    });

    if (!sandbox || !isFhirReleaseEnabled(sandbox.fhirVersion)) {
      res.status(404).json({ error: 'Sandbox not found.' });
      return;
    }

    const userId = req.sessionAuth?.userId;
    const isOwner = sandbox.createdByUserId === userId;
    const isGlobalAdmin = hasPermission(req.effectivePermissions, 'global_manage');
    const isCollaboratorAdmin = sandbox.collaborators.some(
      (c) => c.userId === userId && (c.role === 'OWNER' || c.role === 'MANAGE'),
    );

    if (!isOwner && !isGlobalAdmin && !isCollaboratorAdmin) {
      res.status(403).json({ error: 'Permission denied: cannot modify this sandbox.' });
      return;
    }

    const updated = await prisma.sandbox.update({
      where: { id: sandbox.id },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(allowOpenAccess !== undefined ? { allowOpenAccess: Boolean(allowOpenAccess) } : {}),
        ...(visibility !== undefined ? { visibility: visibility === 'PUBLIC' ? 'PUBLIC' : 'PRIVATE' } : {}),
      },
    });

    res.json({ sandbox: updated });
  });

  // 5. POST /api/sandboxes/:sandboxId/reset (Reset partition data)
  router.post('/api/sandboxes/:sandboxId/reset', async (req: Request, res: Response): Promise<void> => {
    const sandboxId = routeParam(req.params.sandboxId);
    const sandbox = await prisma.sandbox.findUnique({ where: { sandboxId } });

    if (!sandbox || !isFhirReleaseEnabled(sandbox.fhirVersion)) {
      res.status(404).json({ error: 'Sandbox not found.' });
      return;
    }

    const userId = req.sessionAuth?.userId;
    const isOwner = sandbox.createdByUserId === userId;
    const isGlobalAdmin = hasPermission(req.effectivePermissions, 'global_manage');

    if (!isOwner && !isGlobalAdmin) {
      res.status(403).json({ error: 'Permission denied: only owners or admins can reset a sandbox.' });
      return;
    }

    // Reset partition in HAPI JPA
    await hapiClient.deletePartition(sandbox.fhirVersion, sandbox.partitionId, sandbox.sandboxId);
    await hapiClient.createPartition(sandbox.fhirVersion, sandbox.partitionId, sandbox.sandboxId, sandbox.description || sandbox.name);

    res.json({ message: `Sandbox '${sandboxId}' FHIR partition successfully reset.` });
  });

  // 6. DELETE /api/sandboxes/:sandboxId (Delete sandbox asynchronously)
  router.delete('/api/sandboxes/:sandboxId', async (req: Request, res: Response): Promise<void> => {
    const sandboxId = routeParam(req.params.sandboxId);
    const sandbox = await prisma.sandbox.findUnique({ where: { sandboxId } });

    if (!sandbox || !isFhirReleaseEnabled(sandbox.fhirVersion)) {
      res.status(404).json({ error: 'Sandbox not found.' });
      return;
    }

    const userId = req.sessionAuth?.userId;
    const isOwner = sandbox.createdByUserId === userId;
    const isGlobalAdmin = hasPermission(req.effectivePermissions, 'global_manage');

    if (!isOwner && !isGlobalAdmin) {
      res.status(403).json({ error: 'Permission denied: cannot delete sandbox.' });
      return;
    }

    const jobService = new JobService(prisma);
    const existing = await prisma.job.findFirst({
      where: {
        jobType: 'SANDBOX_PURGE',
        status: { in: ['queued', 'in_progress'] },
        sandboxId: sandbox.id,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (existing) {
      res.status(202).json({
        message: `Sandbox '${sandbox.sandboxId}' deletion is already in progress and may take a while to complete.`,
        job: existing,
      });
      return;
    }

    const job = await jobService.enqueueJob(
      {
        name: `Purge sandbox '${sandbox.name}'`,
        jobType: 'SANDBOX_PURGE',
        sandboxId: sandbox.id,
        input: {
          sandboxId: sandbox.sandboxId,
          partitionId: sandbox.partitionId,
          fhirVersion: sandbox.fhirVersion,
        },
      },
      userId,
    );

    res.status(202).json({
      message: `Sandbox '${sandbox.sandboxId}' will be deleted asynchronously. It may not disappear immediately while data is purged.`,
      job,
    });
  });

  // 7. Collaborators: POST /api/sandboxes/:sandboxId/collaborators
  router.post('/api/sandboxes/:sandboxId/collaborators', requirePermission('sandboxes_shared'), async (req: Request, res: Response): Promise<void> => {
    const sandboxId = routeParam(req.params.sandboxId);
    const parent = await sandboxAccess(req.sessionAuth?.userId, sandboxId, true, req.effectivePermissions?.global_manage);
    const { email, role = 'READ_WRITE' } = req.body;
    if (!['MANAGE', 'READ_WRITE', 'READ_ONLY'].includes(role)) throw new HostingError(400, 'Invalid collaborator role.');
    const existingMember = typeof email === 'string' ? await prisma.user.findFirst({ where: { email: { equals: email.trim(), mode: 'insensitive' } } }) : null;
    const prior = existingMember ? parent.collaborators.find(member => member.userId === existingMember.id)?.role : null;
    if ((role === 'MANAGE' || prior === 'MANAGE' || prior === 'OWNER') && parent.createdByUserId !== req.sessionAuth?.userId && !req.effectivePermissions?.global_manage) throw new HostingError(403, 'Only the owner can manage sandbox administrators.');

    if (!email) {
      res.status(400).json({ error: 'email is required.' });
      return;
    }

    const sandbox = await prisma.sandbox.findUnique({ where: { sandboxId } });
    if (!sandbox || !isFhirReleaseEnabled(sandbox.fhirVersion)) {
      res.status(404).json({ error: 'Sandbox not found.' });
      return;
    }

    const targetUser = await prisma.user.findFirst({
      where: { email: { equals: email.trim(), mode: 'insensitive' } },
    });

    if (!targetUser) {
      res.status(404).json({ error: `User with email '${email}' not found.` });
      return;
    }

    const collaborator = await prisma.sandboxCollaborator.upsert({
      where: {
        sandboxId_userId: {
          sandboxId: sandbox.id,
          userId: targetUser.id,
        },
      },
      create: {
        sandboxId: sandbox.id,
        userId: targetUser.id,
        role,
      },
      update: {
        role,
      },
      include: {
        user: { select: { id: true, email: true, displayName: true } },
      },
    });

    res.status(201).json({ collaborator });
  });

  // 8. Collaborators: DELETE /api/sandboxes/:sandboxId/collaborators/:userId
  router.delete('/api/sandboxes/:sandboxId/collaborators/:userId', requirePermission('sandboxes_shared'), async (req: Request, res: Response): Promise<void> => {
    const sandboxId = routeParam(req.params.sandboxId);
    const userId = routeParam(req.params.userId);
    const parent = await sandboxAccess(req.sessionAuth?.userId, sandboxId, true, req.effectivePermissions?.global_manage);
    const prior = parent.collaborators.find(member => member.userId === userId)?.role;
    if (['MANAGE', 'OWNER'].includes(prior || '') && parent.createdByUserId !== req.sessionAuth?.userId && !req.effectivePermissions?.global_manage) throw new HostingError(403, 'Only the owner can remove sandbox administrators.');
    const sandbox = await prisma.sandbox.findUnique({ where: { sandboxId } });
    if (!sandbox || !isFhirReleaseEnabled(sandbox.fhirVersion)) {
      res.status(404).json({ error: 'Sandbox not found.' });
      return;
    }

    await prisma.sandboxCollaborator.deleteMany({
      where: {
        sandboxId: sandbox.id,
        userId,
      },
    });

    res.json({ message: 'Collaborator removed successfully.' });
  });

  return router;
}
