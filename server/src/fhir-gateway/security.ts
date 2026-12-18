import type { PrismaClient, Sandbox, SmartAuthSession } from '@prisma/client';
import type { EffectivePermissions } from '@fhir-studio/core';
import type { SessionAuthContext } from '../authentication/requireAuthentication.js';
import { extractBearerToken } from '../authentication/apiToken.js';
import { hasPermission } from '../authorization/permissions.js';
import {
  isSmartScopePermitted,
  mapHttpMethodToAction,
  parseSmartV2Scopes,
} from '../smart-idp/scopes.js';

/** Native HAPI bulk export operations delegated by the sandbox gateway. */
export function isDelegatedBulkExport(method: string, path: string): boolean {
  const parts = path.split('?')[0].split('/').filter(Boolean);
  const verb = method.toUpperCase();
  if (parts.length === 1 && parts[0] === '$export') return verb === 'GET';
  if (parts.length === 1 && parts[0] === '$export-poll-status') return verb === 'GET' || verb === 'DELETE';
  if (parts.length === 2 && parts[0] === 'Patient' && parts[1] === '$export') return verb === 'GET';
  if (
    parts.length === 3 &&
    parts[0] === 'Group' &&
    parts[2] === '$export' &&
    /^[A-Za-z0-9.-]{1,64}$/.test(parts[1])
  ) {
    return verb === 'GET';
  }
  return false;
}

const FHIR_RESOURCE_TYPE = /^[A-Z][A-Za-z0-9]+$/;
const FHIR_RESOURCE_ID = /^[A-Za-z0-9.-]{1,64}$/;

const READ_ONLY_TERMINOLOGY_OPERATIONS = new Set([
  'validate-code', 'expand', 'lookup', 'subsumes', 'find-matches', 'meta',
]);

/** Type and instance $validate are read-only and safe to delegate. */
export function isDelegatedValidateOperation(method: string, path: string): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  const parts = path.split('?')[0].split('/').filter(Boolean);
  if (parts.length === 1 && parts[0] === '$validate') return true;
  if (parts.length === 2 && FHIR_RESOURCE_TYPE.test(parts[0]) && parts[1] === '$validate') return true;
  return parts.length === 3 &&
    FHIR_RESOURCE_TYPE.test(parts[0]) &&
    FHIR_RESOURCE_ID.test(parts[1]) &&
    parts[2] === '$validate';
}

/** Read-only terminology and metadata operations that stay inside the authorized tenant. */
export function isDelegatedTerminologyOperation(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  if (verb !== 'GET' && verb !== 'POST') return false;
  const parts = path.split('?')[0].split('/').filter(Boolean);
  const operation = parts[parts.length - 1];
  if (!operation?.startsWith('$')) return false;
  if (!READ_ONLY_TERMINOLOGY_OPERATIONS.has(operation.slice(1).toLowerCase())) return false;
  if (parts.length === 1) return true;
  if (!FHIR_RESOURCE_TYPE.test(parts[0])) return false;
  return parts.length === 2 || (parts.length === 3 && FHIR_RESOURCE_ID.test(parts[1]));
}

/** Library/$evaluate is delegated only after Endpoint addresses are bound to this sandbox. */
export function isDelegatedLibraryEvaluate(method: string, path: string): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  const parts = path.split('?')[0].split('/').filter(Boolean);
  if (parts.length === 2 && parts[0] === 'Library' && parts[1] === '$evaluate') return true;
  return parts.length === 3 &&
    parts[0] === 'Library' &&
    FHIR_RESOURCE_ID.test(parts[1]) &&
    parts[2] === '$evaluate';
}

export function isDelegatedGatewayOperation(method: string, path: string): boolean {
  return isDelegatedBulkExport(method, path)
    || isDelegatedValidateOperation(method, path)
    || isDelegatedTerminologyOperation(method, path)
    || isDelegatedLibraryEvaluate(method, path);
}

const EXPORT_TYPE = /^[A-Z][A-Za-z0-9]+$/;

function queryValues(query: Record<string, unknown> | undefined, name: string): string[] {
  const raw = query?.[name];
  if (raw == null || raw === '') return [];
  return (Array.isArray(raw) ? raw : [raw]).flatMap((value) => String(value).split(',')).map((value) => value.trim()).filter(Boolean);
}

function hasUserOrSystemRead(scopes: ReturnType<typeof parseSmartV2Scopes>, resourceType: string): boolean {
  const unrestricted = scopes.filter((scope) => scope.context === 'user' || scope.context === 'system');
  return isSmartScopePermitted(unrestricted, { resourceType, action: 'r' })
    || isSmartScopePermitted(unrestricted, { resourceType, action: 's' });
}

/** SMART bulk export requires user/system read (or search) for every exported type. */
export function authorizeSmartBulkExport(
  scopeString: string | undefined,
  method: string,
  path: string,
  query?: Record<string, unknown>,
): { authorized: true } | { authorized: false; reason: string } {
  const scopes = parseSmartV2Scopes(scopeString);
  const parts = path.split('?')[0].split('/').filter(Boolean);
  if (parts[0] === '$export-poll-status') {
    const canPoll = scopes.some((scope) =>
      (scope.context === 'user' || scope.context === 'system')
      && (scope.actions?.includes('r') || scope.actions?.includes('s')),
    );
    if (!canPoll) return { authorized: false, reason: 'Forbidden: bulk export status requires a user or system read scope' };
    return { authorized: true };
  }
  if (parts[0] === 'Patient' && parts[1] === '$export' && !hasUserOrSystemRead(scopes, 'Patient')) {
    return { authorized: false, reason: 'Forbidden: patient bulk export requires user or system Patient read access' };
  }
  if (parts[0] === 'Group' && parts[2] === '$export' && !hasUserOrSystemRead(scopes, 'Group')) {
    return { authorized: false, reason: 'Forbidden: group bulk export requires user or system Group read access' };
  }
  const types = queryValues(query, '_type');
  if (types.some((type) => !EXPORT_TYPE.test(type))) {
    return { authorized: false, reason: 'Forbidden: bulk export _type values must be FHIR resource types' };
  }
  if (types.length === 0) {
    if (!hasUserOrSystemRead(scopes, '*')) {
      return { authorized: false, reason: 'Forbidden: bulk export without _type requires user or system wildcard read access' };
    }
    return { authorized: true };
  }
  for (const type of types) {
    if (!hasUserOrSystemRead(scopes, type)) {
      return { authorized: false, reason: `Forbidden: bulk export requires user or system read access to ${type}` };
    }
  }
  return { authorized: true };
}

export interface SandboxAuthResult {
  authorized: boolean;
  reason?: string;
  isSmartClient?: boolean;
  smartSession?: SmartAuthSession;
  patientRestricted?: boolean;
}
export async function verifySandboxAccess(
  prisma: PrismaClient,
  sandbox: Sandbox,
  authHeader: string | undefined,
  sessionAuth: SessionAuthContext | undefined,
  effectivePermissions: EffectivePermissions | undefined,
  request?: { method: string; path: string; resourceType?: string; query?: Record<string, unknown> },
): Promise<SandboxAuthResult> {
  const bearer = extractBearerToken(authHeader);
  // Explicit SMART credentials never inherit a browser session or open-access authority.
  if (bearer && sessionAuth?.sessionId !== '') {
    const session = await prisma.smartAuthSession.findFirst({
      where: {
        accessToken: bearer,
        isRevoked: false,
        sandboxId: sandbox.sandboxId,
        sandboxRowId: sandbox.id,
      },
    });
    if (
      !session ||
      session.sandboxRowId !== sandbox.id ||
      !session.tokenExpiresAt ||
      session.tokenExpiresAt < new Date()
    )
      return { authorized: false, reason: 'Invalid or expired sandbox token' };
    const client = await prisma.application.findUnique({
      where: { clientId: session.clientId },
      include: { hostedApplication: true },
    });
    if (!client)
      return { authorized: false, reason: 'Unregistered SMART client' };
    const app = client.hostedApplication;
    if (
      app &&
      (app.deletedAt ||
        app.suspended ||
        (client.hostedChannel !== 'published' || !app.publishedBuildId))
    )
      return { authorized: false, reason: 'Hosted application is unavailable' };
    // Operations may read or mutate resource types beyond the URL's first type.
    // An ordinary resource grant cannot authorize $everything, $graphql, or CQL endpoints.
    if (request && isDelegatedBulkExport(request.method, request.path)) {
      const exportAccess = authorizeSmartBulkExport(session.scope, request.method, request.path, request.query);
      if (!exportAccess.authorized) return { authorized: false, reason: exportAccess.reason };
      return { authorized: true, isSmartClient: true, smartSession: session, patientRestricted: false };
    }
    if (request && isDelegatedLibraryEvaluate(request.method, request.path)) {
      const scopes = parseSmartV2Scopes(session.scope);
      if (
        !isSmartScopePermitted(scopes, { resourceType: 'Library', action: 'r' }) &&
        !isSmartScopePermitted(scopes, { resourceType: 'Library', action: 's' })
      )
        return { authorized: false, reason: 'Forbidden: Library/$evaluate requires Library read access' };
      return { authorized: true, isSmartClient: true, smartSession: session, patientRestricted: false };
    }
    if (request?.path.split('/').some(segment => segment.startsWith('$')))
      return { authorized: false, reason: 'Forbidden: SMART applications require an explicitly supported FHIR resource operation' };
    const scopes = parseSmartV2Scopes(session.scope);
    if (
      request &&
      !['/metadata', '/.well-known/smart-configuration'].includes(request.path)
    ) {
      if (!request.resourceType)
        return {
          authorized: false,
          reason:
            'Forbidden: SMART batch and untyped operations are not permitted',
        };
      const parts = request.path.split('/').filter(Boolean);
      const ordinaryPath = parts.length === 1 ||
        (parts.length === 2 && (!parts[1].startsWith('_') || ['_search', '_history'].includes(parts[1]))) ||
        ([3, 4].includes(parts.length) && !parts[1].startsWith('_') && parts[2] === '_history');
      if (!ordinaryPath)
        return { authorized: false, reason: 'Forbidden: SMART compartment and extended paths require explicit resource authorization' };
      const action = parts.length === 2 && parts[1] === '_history' && ['GET', 'HEAD'].includes(request.method)
        ? 's'
        : mapHttpMethodToAction(request.method, request.path);
      if (
        !isSmartScopePermitted(scopes, {
          resourceType: request.resourceType,
          action,
        })
      )
        return {
          authorized: false,
          reason: 'Forbidden: granted scopes do not permit this operation',
        };
      const unrestricted = isSmartScopePermitted(
        scopes.filter((s) => s.context === 'user' || s.context === 'system'),
        { resourceType: request.resourceType, action },
      );
      if (!unrestricted && !session.patientFhirId)
        return {
          authorized: false,
          reason: 'Forbidden: patient launch context is required',
        };
      return {
        authorized: true,
        isSmartClient: true,
        smartSession: session,
        patientRestricted: !unrestricted,
      };
    }
    return { authorized: true, isSmartClient: true, smartSession: session };
  }
  if (
    hasPermission(effectivePermissions, 'global_manage') ||
    sandbox.createdByUserId === sessionAuth?.userId
  )
    return { authorized: true };
  if (sessionAuth) {
    const member = await prisma.sandboxCollaborator.findUnique({
      where: {
        sandboxId_userId: { sandboxId: sandbox.id, userId: sessionAuth.userId },
      },
    });
    if (member) {
      if (
        member.role === 'READ_ONLY' &&
        request &&
        !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
        !(request.method === 'POST' && request.path.endsWith('/_search')) &&
        !isDelegatedValidateOperation(request.method, request.path) &&
        !isDelegatedTerminologyOperation(request.method, request.path) &&
        !isDelegatedLibraryEvaluate(request.method, request.path)
      )
        return {
          authorized: false,
          reason: 'Forbidden: read-only sandbox collaborator',
        };
      return { authorized: true };
    }
  }
  return sandbox.allowOpenAccess
    ? { authorized: true }
    : { authorized: false, reason: 'Sandbox authorization required' };
}
