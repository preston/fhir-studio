import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { GitHubInstallation } from '@fhir-studio/core';
import { getPrisma } from '../db/prisma.js';
import { HostingError, assertDeploymentPermission } from './access.js';
import type { HostingConfig } from './config.js';

export interface GitHubRepo {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  archived: boolean;
  permissions?: { push?: boolean; pull?: boolean };
}
interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  refresh_token_expires_in: number;
}
export function encrypt(value: unknown, config: HostingConfig): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    Buffer.from(config.encryptionKey, 'base64'),
    iv,
  );
  const data = Buffer.concat([
    cipher.update(JSON.stringify(value)),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}
export function decrypt<T>(value: string, config: HostingConfig): T {
  const data = Buffer.from(value, 'base64url');
  const previous = (process.env.FHIR_STUDIO_HOSTING_ENCRYPTION_KEY_PREVIOUS || '').split(',').map(value=>value.trim()).filter(Boolean);
  for (const key of [config.encryptionKey, ...previous]) {
    if (Buffer.from(key, 'base64').length !== 32) throw new Error('Hosting encryption keys must contain 32 bytes.');
    try {
      const cipher = crypto.createDecipheriv('aes-256-gcm',Buffer.from(key,'base64'),data.subarray(0,12));
      cipher.setAuthTag(data.subarray(12,28));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString()) as T;
    } catch { /* Try the previous key during operator-managed rotation. */ }
  }
  throw new Error('Stored GitHub authorization could not be decrypted. Reconnect GitHub or restore the configured encryption key.');
}
export async function github<T>(
  token: string,
  endpoint: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  if (!endpoint.startsWith('/') || endpoint.startsWith('//'))
    throw new HostingError(400, 'Invalid GitHub API path.');
  const response = await fetch(`https://api.github.com${endpoint}`, {
    method,
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    if (
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.get('x-ratelimit-remaining') === '0' ||
          response.headers.has('retry-after')))
    )
      throw new HostingError(
        503,
        'GitHub rate limit reached. Retry after the GitHub reset time.',
        'retry',
      );
    const recovery =
      response.status === 401
        ? 'reconnect'
        : response.status === 403 || response.status === 404
          ? 'repository-access'
          : response.status === 409 || response.status === 422
            ? 'conflict'
            : 'retry';
    throw new HostingError(
      response.status === 401
        ? 401
        : response.status === 429 || response.status >= 500
          ? 503
          : 409,
      `GitHub request failed (${response.status}). ${recovery === 'conflict' ? 'Refresh the branch or choose a writable branch; your changes were not overwritten.' : 'Check repository permissions, organization approval, and Actions availability.'}`,
      recovery,
      response.status,
    );
  }
  return response.status === 204
    ? (undefined as T)
    : ((await response.json()) as T);
}
export async function oauth(
  config: HostingConfig,
  body: Record<string, string>,
): Promise<Tokens> {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      ...body,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const tokens = (await res.json()) as Tokens;
  if (res.status === 429 || res.status >= 500)
    throw new HostingError(
      503,
      'GitHub authorization service is temporarily unavailable. Your connection has been preserved.',
      'retry',
    );
  if (
    !res.ok ||
    !tokens.access_token ||
    !tokens.refresh_token ||
    !tokens.expires_in
  )
    throw new HostingError(
      401,
      'GitHub authorization expired or was revoked. Reconnect GitHub.',
      'reconnect',
    );
  return tokens;
}
export function tokenData(tokens: Tokens, config: HostingConfig) {
  return {
    encryptedTokens: encrypt(tokens, config),
    expiresAt: new Date(Date.now() + tokens.expires_in * 1000),
    refreshExpiresAt: new Date(
      Date.now() + tokens.refresh_token_expires_in * 1000,
    ),
    status: 'CONNECTED',
  };
}
export async function userGitHubAuth(
  userId: string,
  config: HostingConfig,
): Promise<{ token: string; githubUserId: string; login: string; expiresAt: Date }> {
  if (!config.appId)
    throw new HostingError(
      503,
      'GitHub source hosting is not configured on this instance.',
    );
  // A PostgreSQL advisory lock serializes rotation across all API and worker instances.
  try {
    return await getPrisma().$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`github:${userId}`}, 0))`;
        await assertDeploymentPermission(tx, userId);
        const row = await tx.gitHubConnection.findUnique({ where: { userId } });
        if (
          !row ||
          row.status !== 'CONNECTED' ||
          row.refreshExpiresAt < new Date()
        )
          throw new HostingError(
            401,
            'Reconnect GitHub in Profile → Connections.',
            'reconnect',
          );
        let tokens = decrypt<Tokens>(row.encryptedTokens, config);
        let expiresAt = row.expiresAt;
        if (row.expiresAt.getTime() < Date.now() + 60_000) {
          tokens = await oauth(config, {
            grant_type: 'refresh_token',
            refresh_token: tokens.refresh_token,
          });
          const updated = tokenData(tokens, config);
          expiresAt = updated.expiresAt;
          await tx.gitHubConnection.update({
            where: { userId },
            data: updated,
          });
        }
        return {
          token: tokens.access_token,
          githubUserId: row.githubUserId,
          login: row.login,
          expiresAt,
        };
      },
      { timeout: 30_000 },
    );
  } catch (error) {
    if (error instanceof HostingError && error.status === 401)
      await getPrisma().gitHubConnection.updateMany({
        where: { userId },
        data: { status: 'RECONNECT_REQUIRED' },
      });
    throw error;
  }
}
export async function userToken(
  userId: string,
  config: HostingConfig,
): Promise<string> {
  return (await userGitHubAuth(userId, config)).token;
}
function installationTargetType(value: {
  target_type?: unknown;
  accountType?: unknown;
}): 'User' | 'Organization' | null {
  if (value.target_type === 'User' || value.target_type === 'Organization')
    return value.target_type;
  if (value.accountType === 'User' || value.accountType === 'Organization')
    return value.accountType;
  return null;
}
/** Personal installations are visible only for the signed-in GitHub account. */
export function isOwnedOrOrgInstallation(
  raw: unknown,
  githubUserId: string,
): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const item = raw as {
    id?: unknown;
    target_type?: unknown;
    account?: { id?: unknown; login?: unknown; type?: unknown };
  };
  const login = item.account?.login;
  if (
    typeof item.id !== 'number' ||
    !Number.isSafeInteger(item.id) ||
    item.id <= 0 ||
    typeof login !== 'string' ||
    login.trim() === ''
  )
    return false;
  const targetType = installationTargetType({
    target_type: item.target_type,
    accountType: item.account?.type,
  });
  if (targetType === 'Organization') return true;
  return targetType === 'User' && String(item.account?.id) === githubUserId;
}
function visibleInstallation(
  raw: unknown,
  githubUserId: string,
): GitHubInstallation | null {
  if (!isOwnedOrOrgInstallation(raw, githubUserId)) return null;
  const item = raw as {
    id: number;
    target_type?: unknown;
    account: { login: string; type?: unknown };
    suspended_at?: unknown;
  };
  const targetType =
    installationTargetType({
      target_type: item.target_type,
      accountType: item.account.type,
    }) === 'Organization'
      ? 'Organization'
      : 'User';
  return {
    id: item.id,
    targetType,
    account: { login: item.account.login },
    suspended_at:
      typeof item.suspended_at === 'string' ? item.suspended_at : null,
    configureUrl:
      targetType === 'Organization'
        ? `https://github.com/organizations/${encodeURIComponent(item.account.login)}/settings/installations/${item.id}`
        : `https://github.com/settings/installations/${item.id}`,
  };
}
export async function listUserInstallations(
  token: string,
  githubUserId: string,
): Promise<GitHubInstallation[]> {
  const visible: GitHubInstallation[] = [];
  for (let page = 1; page <= 100; page++) {
    const result = await github<{ installations?: unknown[] }>(
      token,
      `/user/installations?per_page=100&page=${page}`,
    );
    const pageItems = Array.isArray(result.installations)
      ? result.installations
      : [];
    for (const item of pageItems) {
      const installation = visibleInstallation(item, githubUserId);
      if (installation) visible.push(installation);
    }
    if (pageItems.length < 100) break;
  }
  return visible;
}
export async function assertUserInstallation(
  token: string,
  githubUserId: string,
  installationId: string,
  options: { requireActive?: boolean } = {},
): Promise<GitHubInstallation> {
  const match = (await listUserInstallations(token, githubUserId)).find(
    (item) => String(item.id) === installationId,
  );
  if (!match || (options.requireActive && match.suspended_at))
    throw new HostingError(
      403,
      'Select a GitHub account or organization where you installed the Studio GitHub App.',
      'repository-access',
    );
  return match;
}
export async function assertRepositoryInUserInstallation(
  token: string,
  githubUserId: string,
  installationId: string,
  repositoryId: string,
): Promise<void> {
  await assertUserInstallation(token, githubUserId, installationId, {
    requireActive: true,
  });
  for (let page = 1; page <= 100; page++) {
    const result = await github<{ repositories?: Array<{ id: number }> }>(
      token,
      `/user/installations/${encodeURIComponent(installationId)}/repositories?per_page=100&page=${page}`,
    );
    const repositories = Array.isArray(result.repositories)
      ? result.repositories
      : [];
    if (repositories.some((repository) => String(repository.id) === repositoryId))
      return;
    if (repositories.length < 100) break;
  }
  throw new HostingError(
    403,
    'Add this repository to the Studio GitHub App installation first.',
    'repository-access',
  );
}
export async function repositoryForUser(
  userId: string,
  repositoryId: string,
  config: HostingConfig,
  write = false,
) {
  if(!repositoryId)throw new HostingError(409,'This application hosts a catalog artifact. Use the catalog release and configuration controls.');
  const auth = await userGitHubAuth(userId, config);
  const token = auth.token;
  try {
    const repo = await github<GitHubRepo>(
      token,
      `/repositories/${encodeURIComponent(repositoryId)}`,
    );
    if (write && (!repo.permissions?.push || repo.archived))
      throw new HostingError(
        403,
        'GitHub repository write access is required.',
        'repository-access',
      );
    return {
      token,
      githubUserId: auth.githubUserId,
      repo,
      base: `/repos/${repo.full_name}`,
    };
  } catch (error) {
    if (error instanceof HostingError && error.status === 401)
      await getPrisma().gitHubConnection.updateMany({
        where: { userId },
        data: { status: 'RECONNECT_REQUIRED' },
      });
    throw error;
  }
}
export async function installationToken(
  installationId: string,
  repositoryId: string,
  config: HostingConfig,
  permissions: { contents: 'read'; actions?: 'read' } = { contents: 'read' },
): Promise<string> {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: config.appId })}`;
  const jwt = `${payload}.${crypto.sign('RSA-SHA256', Buffer.from(payload), config.privateKey).toString('base64url')}`;
  return (
    await github<{ token: string }>(
      jwt,
      `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      'POST',
      {
        repository_ids: [Number(repositoryId)],
        permissions,
      },
    )
  ).token;
}
export async function lockApplication(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hosted:${id}`}, 0))`;
}
