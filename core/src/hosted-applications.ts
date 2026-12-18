export type ApplicationCollaboratorRole = 'MANAGE' | 'READ_WRITE' | 'READ_ONLY';
export interface ApplicationCapabilities {
  read: boolean;
  develop: boolean;
  publish: boolean;
  manageCollaborators: boolean;
  own: boolean;
}
export interface HostedApplication {
  sourceKind?: 'repository' | 'artifact';
  integrationClientId?: string | null;
  integrationOrigin?: unknown;
  id: string;
  name: string;
  description: string;
  ownerUserId: string;
  transferToUserId?: string | null;
  repositoryId: string;
  repository: string;
  installationId: string;
  branch: string;
  /** Repository-relative directory containing ready-to-serve static assets; '.' is the repository root. */
  staticDirectory?: string;
  projectDirectory: string;
  buildCommand: string;
  outputDirectory: string;
  nodeVersion: string;
  launchPath: string;
  callbackPath: string;
  scope: string;
  suspended: boolean;
  isTemplate: boolean;
  templateVisibility: 'PRIVATE' | 'PUBLIC';
  templateCommit: string | null;
  publishedBuildId: string | null;
  desiredBuildId: string | null;
  publishedUrl: string;
  capabilities: ApplicationCapabilities;
  collaborators: Array<{
    userId: string;
    role: ApplicationCollaboratorRole;
    user: { email: string | null; displayName: string | null };
  }>;
  builds: HostedBuild[];
}
export interface HostedBuild {
  revisionDigest?: string | null;
  publicConfiguration?: Record<string, string | number | boolean>;
  runtimeContract?: { launch_path?: string; callback_paths?: string[]; scopes?: string[]; fhir_versions?: string[] } | null;
  artifactSource?: { immutable_id?: string; sha256?: string } | null;
  id: string;
  branch: string;
  commit: string;
  runId: string | null;
  runAttempt: number;
  status: string;
  error: string | null;
  githubUrl: string | null;
  createdAt: string;
  requestedByUserId: string | null;
  githubActor: string | null;
  launchPath: string;
  callbackPath: string;
  scope: string;
}
export interface GitHubInstallation {
  id: number;
  targetType: 'User' | 'Organization';
  account: { login: string };
  suspended_at: string | null;
  configureUrl: string;
}
export interface GitHubConnectionStatus {
  login?: string;
  status?: string;
  expiresAt?: string;
  installations?: GitHubInstallation[];
  installUrl?: string;
}
export interface RepositoryFile {
  path: string;
  content: string;
}
export interface RepositorySnapshot {
  commit: string;
  branch: string;
  files: Array<{ path: string; size: number }>;
}
