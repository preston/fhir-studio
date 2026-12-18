// Author: Preston Lee

import express, { type Request, type Response, type Router } from 'express';
import axios from 'axios';
import {
  HAPI_DEFAULT_PARTITION_NAME,
  isKnowledgePublishResourceType,
  isHapiNonPartitionableResourceType,
  resolveHapiPartitionName,
} from '@fhir-studio/core';
import { getPrisma } from '../db/prisma.js';
import {
  HapiPartitionClient,
  isFhirReleaseEnabled,
  assertFhirReleaseEnabled,
} from '../hapi/partition_client.js';
import { postFhirBatchBundle, type FhirBatchBundle } from '../hapi/batch.js';
import {
  isDelegatedGatewayOperation,
  isDelegatedLibraryEvaluate,
  isDelegatedValidateOperation,
  verifySandboxAccess,
} from './security.js';
import { rewriteFhirPayload, rewriteHeaderUrl } from './url_rewriter.js';
import { hasPermission } from '../authorization/permissions.js';
import { loadStudioOrigin } from '../hosted/config.js';

import { routeParam } from '../http/routeParam.js';
import { isSafeFhirPath, isSafeFhirBundle, isUnsafeHapiOperationPath } from './path.js';
import { patientSearchConstraint, validPatientWriteAssociation } from './patient-scope.js';
import { publicHttpUrl } from '../http/public-request.js';

const READ_ONLY_KNOWLEDGE_OPERATIONS = new Set([
  'validate', 'validate-code', 'expand', 'lookup', 'subsumes', 'find-matches', 'meta',
]);

function isKnowledgeMutationRequest(method: string, path: string, resourceType?: string): boolean {
  const pathOnly = path.split('?')[0];
  const operation = /(?:^|\/)\$([^/]+)$/.exec(pathOnly)?.[1].toLowerCase();
  // CQL remote Endpoint parameters can escape the authorized tenant even on a clinical type.
  if (operation && ['evaluate', 'cql', 'evaluate-measure'].includes(operation)) return true;
  if (!isKnowledgePublishResourceType(resourceType) && !isHapiNonPartitionableResourceType(resourceType)) return false;
  if (operation) return !READ_ONLY_KNOWLEDGE_OPERATIONS.has(operation);
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return false;
  if (m === 'POST' && pathOnly.includes('/_search')) {
    return false;
  }
  return m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE';
}

function subscriptionEndpointRejected(value: unknown): boolean {
  if (typeof value !== 'string' || !value) return false;
  try {
    publicHttpUrl(value);
    return false;
  } catch {
    return true;
  }
}

function rejectsSubscriptionEndpoint(resource: unknown): boolean {
  if (!resource || typeof resource !== 'object') return false;
  const subscription = resource as { resourceType?: string; endpoint?: unknown; channel?: { endpoint?: unknown } };
  if (subscription.resourceType !== 'Subscription') return false;
  // R4 stores the URL on channel.endpoint. R5 stores it on Subscription.endpoint.
  return subscriptionEndpointRejected(subscription.channel?.endpoint)
    || subscriptionEndpointRejected(subscription.endpoint);
}

function walkBundleEntries(bundle: FhirBatchBundle, visit: (entry: NonNullable<FhirBatchBundle['entry']>[number]) => boolean, depth = 0): boolean {
  if (depth > 10) return true;
  for (const entry of bundle.entry || []) {
    if (visit(entry)) return true;
    const resource = entry.resource as { resourceType?: string; type?: string; entry?: FhirBatchBundle['entry'] } | undefined;
    if (resource?.resourceType === 'Bundle' && ['batch', 'transaction'].includes(resource.type ?? '')) {
      if (walkBundleEntries(resource as FhirBatchBundle, visit, depth + 1)) return true;
    }
  }
  return false;
}

function bundleMutatesDefaultKnowledge(bundle: FhirBatchBundle): boolean {
  return walkBundleEntries(bundle, (entry) => {
    const rt =
      String(entry.request?.url || '').split('?')[0].split('/')[0] ||
      entry.resource?.resourceType;
    const method = String(entry.request?.method || 'GET').toUpperCase();
    return isKnowledgeMutationRequest(method, String(entry.request?.url || ''), rt);
  });
}

function bundleRejectsSubscriptionWrite(bundle: FhirBatchBundle): boolean {
  return walkBundleEntries(bundle, (entry) => {
    const method = String(entry.request?.method || '').toUpperCase();
    const path = String(entry.request?.url || '').split('?')[0];
    const type = path.split('/').filter(Boolean)[0];
    if (method === 'PATCH' && type === 'Subscription') return true;
    return ['POST', 'PUT', 'PATCH'].includes(method) && rejectsSubscriptionEndpoint(entry.resource);
  });
}

function libraryEvaluateEndpointsMatch(body: unknown, proxyBaseUrl: string): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const parameters = body as { resourceType?: string; parameter?: Array<{ name?: string; resource?: { resourceType?: string; address?: unknown } }> };
  if (parameters.resourceType !== 'Parameters' || !Array.isArray(parameters.parameter)) return false;
  const expected = proxyBaseUrl.replace(/\/+$/, '');
  const required = ['dataEndpoint', 'contentEndpoint', 'terminologyEndpoint'];
  return required.every((name) => {
    const match = parameters.parameter!.find((parameter) => parameter.name === name);
    const address = typeof match?.resource?.address === 'string' ? match.resource.address.replace(/\/+$/, '') : '';
    return match?.resource?.resourceType === 'Endpoint' && address === expected;
  });
}

export function createFhirGatewayRouter(): Router {
  const router = express.Router();
  const prisma = getPrisma();
  const hapiClient = new HapiPartitionClient();
  const studioOrigin = loadStudioOrigin();

  // Handler for /api/sandboxes/:sandboxId/fhir/:version and all subpaths
  const proxyHandler = async (req: Request, res: Response): Promise<void> => {
    // FHIR Binary and narrative content must never become executable Studio-origin documents.
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const sandboxId = routeParam(req.params.sandboxId);
    if (sandboxId.toLowerCase() === '_all') {
      res.status(400).json({
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'invalid', diagnostics: 'Sandbox id _ALL is reserved.' }],
      });
      return;
    }
    const versionParam = (routeParam(req.params.version) || 'r4').toUpperCase();

    try {
      assertFhirReleaseEnabled(versionParam);
    } catch (err: any) {
      res.status(400).json({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'invalid',
            diagnostics: err?.message || `Unsupported or disabled FHIR version '${versionParam}'.`,
          },
        ],
      });
      return;
    }

    const sandbox = await prisma.sandbox.findUnique({
      where: { sandboxId },
    });

    if (!sandbox || !isFhirReleaseEnabled(sandbox.fhirVersion)) {
      res.status(404).json({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'not-found',
            diagnostics: `Sandbox '${sandboxId}' not found.`,
          },
        ],
      });
      return;
    }

    if (sandbox.fhirVersion.toUpperCase() !== versionParam) {
      res.status(400).json({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'invalid',
            diagnostics: `Sandbox '${sandboxId}' is configured for FHIR ${sandbox.fhirVersion}, but request specified ${versionParam}.`,
          },
        ],
      });
      return;
    }

    // Determine subpath within FHIR endpoint (`*path` is string[] under Express 5 types)
    const pathParam = req.params.path;
    const subpath = Array.isArray(pathParam)
      ? (pathParam.length > 0 ? `/${pathParam.join('/')}` : '')
      : pathParam
        ? `/${pathParam}`
        : '';
    if (!isSafeFhirPath(subpath)) { res.sendStatus(400); return; }
    const operationSegment = subpath.split('/').some((segment) => segment.startsWith('$'));
    if (
      isUnsafeHapiOperationPath(subpath) ||
      (operationSegment && !isDelegatedGatewayOperation(req.method, subpath))
    ) {
      res.status(403).json({ error: 'HAPI system administration is not exposed through sandbox endpoints.' });
      return;
    }
    const forwardedQuery = { ...req.query };
    let forwardedBody: unknown = req.body;

    // Extract potential resourceType from subpath
    const pathSegments = subpath.split('/').filter(Boolean);
    let resourceType: string | undefined = undefined;
    if (pathSegments.length > 0 && /^[A-Z][A-Za-z0-9]+$/.test(pathSegments[0])) {
      resourceType = pathSegments[0];
    }
    if (resourceType === 'Binary') res.setHeader('Content-Disposition', 'attachment');

    // Access control verification
    const authHeader = req.get('authorization');
    const accessResult = await verifySandboxAccess(
      prisma,
      sandbox,
      authHeader,
      req.sessionAuth,
      req.effectivePermissions,
      {
        method: req.method,
        path: subpath,
        resourceType,
        query: req.query as Record<string, unknown>,
      },
    );

    if (!accessResult.authorized) {
      const status = accessResult.reason?.startsWith('Forbidden:') ? 403 : 401;
      res.status(status).json({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'security',
            diagnostics: accessResult.reason || 'Unauthorized sandbox access',
          },
        ],
      });
      return;
    }

    const hapiBaseUrl = hapiClient.getHapiBaseUrl(versionParam);
    const publicOrigin = studioOrigin;
    const proxyBaseUrl = `${publicOrigin}/api/sandboxes/${sandboxId}/fhir/${versionParam.toLowerCase()}`;
    const postSearch = req.method === 'POST' && pathSegments.length === 2 && pathSegments[1] === '_search';
    const searchBody: Record<string, unknown> = postSearch && req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : {};
    if (accessResult.isSmartClient && [req.query, searchBody].some(params =>
      Object.keys(params).some(key => key.startsWith('_include') || key.startsWith('_revinclude')),
    )) {
      res.status(403).json({ error: 'SMART include and revinclude searches are not supported; request each resource type using its granted scopes.' });
      return;
    }
    if (postSearch && !req.is('application/x-www-form-urlencoded')) {
      res.status(415).json({ error: 'FHIR POST searches require application/x-www-form-urlencoded parameters.' });
      return;
    }
    if (accessResult.patientRestricted && accessResult.smartSession?.patientFhirId && resourceType) {
      const patientId = accessResult.smartSession.patientFhirId;
      const parts = subpath.split('/').filter(Boolean);
      const search = postSearch || (parts.length === 1 && ['GET', 'HEAD'].includes(req.method));
      if (!search && !['GET', 'HEAD'].includes(req.method) && (Object.keys(forwardedQuery).length || req.get('If-None-Exist') || (req.method !== 'POST' && !parts[1]))) { res.status(403).json({ error: 'Conditional patient-scoped writes are not supported.' }); return; }
      if ([req.query, searchBody].some(params => Object.keys(params).some(key => key === '_has' || key.startsWith('_has:'))) || parts.some(p => p.startsWith('$') || p === '_history') || parts.length > 2) {
        res.status(403).json({ error: 'Patient-scoped operations must stay within the launch patient compartment.' }); return;
      }
      const patientConstraint = patientSearchConstraint(versionParam, resourceType, patientId);
      if (!patientConstraint) {
        res.status(403).json({ error: `Patient-scoped access is not supported for ${resourceType}.` }); return;
      }
      if (search) {
        Object.assign(forwardedQuery, patientConstraint);
        if (postSearch) forwardedBody = { ...searchBody, ...patientConstraint };
      } else if (resourceType === 'Patient') {
        if (parts[1] !== patientId) { res.sendStatus(403); return; }
        if (!['GET', 'HEAD'].includes(req.method)) {
          const body = req.body as { resourceType?: unknown; id?: unknown } | undefined;
          if (req.method !== 'PUT' || body?.resourceType !== 'Patient' || body.id !== patientId) { res.sendStatus(403); return; }
          const existing = await axios.get<{ entry?: Array<{ resource?: { id?: string } }> }>(`${hapiBaseUrl}/${sandbox.sandboxId}/Patient`, { params: { _id: patientId, _count: 1 }, timeout: 15_000 });
          if (!existing.data.entry?.some(entry => entry.resource?.id === patientId)) { res.sendStatus(403); return; }
        }
      } else {
        if (!['GET', 'HEAD', 'DELETE'].includes(req.method)) {
          const body = req.body as { resourceType?: unknown; id?: unknown } | undefined;
          if (!['POST', 'PUT'].includes(req.method) || body?.resourceType !== resourceType
            || (req.method === 'PUT' && (!parts[1] || body.id !== parts[1]))
            || !validPatientWriteAssociation(resourceType, body, patientId, proxyBaseUrl)) { res.sendStatus(403); return; }
        }
        if (parts[1]) {
          const existing = await axios.get<{ entry?: Array<{ resource?: { id?: string } }> }>(`${hapiBaseUrl}/${sandbox.sandboxId}/${resourceType}`, { params: { ...patientConstraint, _id: parts[1], _count: 1 }, timeout: 15_000 });
          if (!existing.data.entry?.some(entry => entry.resource?.id === parts[1])) { res.sendStatus(403); return; }
        }
      }
    }

    // Global knowledge (HAPI DEFAULT / HAPI-1318 types) is write-gated by knowledge_publish.
    // Sandbox owners, collaborators, open-access, and SMART clients must not bypass
    // POST /api/knowledge/publish by writing Library/ValueSet/… via the sandbox FHIR base.
    const denyKnowledgeWrite = () => {
      res.status(403).json({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'forbidden',
            diagnostics:
              'Writing global knowledge resources (Library, ValueSet, CodeSystem, …) requires the knowledge_publish permission via POST /api/knowledge/publish.',
          },
        ],
      });
    };
    const canPublishKnowledge =
      hasPermission(req.effectivePermissions, 'knowledge_publish') ||
      hasPermission(req.effectivePermissions, 'global_manage');

    // Root batch/transaction Bundles may mix partitionable clinical resources with
    // HAPI non-partitionable conformance types (StructureDefinition, ValueSet, …).
    const body = req.body;
    const isRootBundlePost =
      req.method === 'POST' &&
      !resourceType &&
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      (body as { resourceType?: string }).resourceType === 'Bundle' &&
      ['batch', 'transaction'].includes(String((body as { type?: string }).type || ''));

    if (isRootBundlePost) {
      if (!isSafeFhirBundle(body)) {
        res.status(400).json({ error: 'Bundle entries must use relative FHIR URLs within this sandbox; partition administration is forbidden.' });
        return;
      }
      if (bundleRejectsSubscriptionWrite(body as FhirBatchBundle)) {
        res.status(400).json({ error: 'Subscription rest-hook endpoints must be public HTTPS URLs.' });
        return;
      }
      if (bundleMutatesDefaultKnowledge(body as FhirBatchBundle) && !canPublishKnowledge) {
        denyKnowledgeWrite();
        return;
      }
      try {
        const result = await postFhirBatchBundle(
          hapiBaseUrl,
          sandbox.sandboxId,
          body as FhirBatchBundle,
          { timeoutMs: 180_000 },
        );
        // Mixed batches may return absolute URLs from both the sandbox and DEFAULT partitions.
        let rewrittenBody = rewriteFhirPayload(
          result.response,
          `${hapiBaseUrl}/${sandbox.sandboxId}`,
          proxyBaseUrl,
        );
        rewrittenBody = rewriteFhirPayload(
          rewrittenBody,
          `${hapiBaseUrl}/${HAPI_DEFAULT_PARTITION_NAME}`,
          proxyBaseUrl,
        );
        res.setHeader('Content-Type', 'application/fhir+json');
        res.status(result.status).send(rewrittenBody);
      } catch (err: any) {
        console.error(`FHIR Gateway Bundle partition routing error:`, err.message);
        res.status(502).json({
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              code: 'transient',
              diagnostics: 'FHIR Gateway could not submit the batch to the FHIR server.',
            },
          ],
        });
      }
      return;
    }

    if (isDelegatedLibraryEvaluate(req.method, subpath)) {
      if (!libraryEvaluateEndpointsMatch(forwardedBody, proxyBaseUrl)) {
        res.status(403).json({
          resourceType: 'OperationOutcome',
          issue: [{
            severity: 'error',
            code: 'forbidden',
            diagnostics: 'Library/$evaluate Endpoint addresses must match this sandbox FHIR base URL.',
          }],
        });
        return;
      }
    } else if (isKnowledgeMutationRequest(req.method, subpath, resourceType) && !canPublishKnowledge) {
      denyKnowledgeWrite();
      return;
    }
    if (req.method === 'PATCH' && resourceType === 'Subscription') {
      res.status(400).json({ error: 'Subscription PATCH is not permitted; replace the resource with PUT using a public HTTPS endpoint.' });
      return;
    }
    if (['POST', 'PUT'].includes(req.method) && resourceType === 'Subscription' && rejectsSubscriptionEndpoint(forwardedBody)) {
      res.status(400).json({ error: 'Subscription rest-hook endpoints must be public HTTPS URLs.' });
      return;
    }

    // Conformance/terminology types must hit DEFAULT (HAPI-1318); clinical types use the sandbox partition.
    const hapiPartitionName = resolveHapiPartitionName(sandbox.sandboxId, resourceType);
    const targetUrl = `${hapiBaseUrl}/${hapiPartitionName}${subpath}`;
    const hapiTenantBaseUrl = `${hapiBaseUrl}/${hapiPartitionName}`;

    const binaryRead = resourceType === 'Binary' && ['GET', 'HEAD'].includes(req.method.toUpperCase());
    try {
      const response = await axios({
        method: req.method,
        url: targetUrl,
        params: forwardedQuery,
        data: ['POST', 'PUT', 'PATCH'].includes(req.method) ? forwardedBody : undefined,
        headers: {
          'Content-Type': req.get('Content-Type') || 'application/fhir+json',
          Accept: req.get('Accept') || 'application/fhir+json',
          ...Object.fromEntries(['Prefer', 'If-Match', 'If-None-Match', 'If-None-Exist', 'If-Modified-Since', 'If-Unmodified-Since']
            .flatMap(name => req.get(name) ? [[name, req.get(name)!]] : [])),
        },
        responseType: binaryRead ? 'arraybuffer' : 'json',
        validateStatus: () => true, // Forward all status codes from HAPI
        timeout: isDelegatedValidateOperation(req.method, subpath) && (resourceType === 'Bundle' || !resourceType) ? 180_000 : 30_000,
      });

      // Rewrite response headers so clients always see the sandbox gateway base URL
      if (response.headers['location']) {
        res.setHeader('Location', rewriteHeaderUrl(response.headers['location'], hapiTenantBaseUrl, proxyBaseUrl) || '');
      }
      if (response.headers['content-location']) {
        res.setHeader('Content-Location', rewriteHeaderUrl(response.headers['content-location'], hapiTenantBaseUrl, proxyBaseUrl) || '');
      }
      if (response.headers['content-type']) {
        res.setHeader('Content-Type', String(response.headers['content-type']));
      }
      for (const name of ['etag', 'last-modified', 'preference-applied', 'retry-after', 'x-progress']) {
        if (response.headers[name]) res.setHeader(name, String(response.headers[name]));
      }

      if (binaryRead) {
        const bytes = response.data ? Buffer.from(response.data as ArrayBuffer) : Buffer.alloc(0);
        res.status(response.status).send(bytes);
        return;
      }

      // Rewrite response payload URLs
      const rewrittenBody = rewriteFhirPayload(response.data, hapiTenantBaseUrl, proxyBaseUrl);

      res.status(response.status).send(rewrittenBody);
    } catch (err: any) {
      console.error(`FHIR Gateway Proxy Error on ${targetUrl}:`, err.message);
      res.status(502).json({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'transient',
              diagnostics: 'FHIR Gateway could not reach the FHIR server.',
          },
        ],
      });
    }
  };

  router.all('/api/sandboxes/:sandboxId/fhir/:version{/*path}', proxyHandler);

  return router;
}
