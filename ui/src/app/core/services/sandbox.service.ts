// Author: Preston Lee

import { Injectable, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, tap } from 'rxjs';
import type { JobStatus, SandboxCollaboratorRole } from '@fhir-studio/core';

export interface SandboxSeedJob {
  id: string;
  status: JobStatus;
  progress: number;
  stage: string | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface SandboxCollaborator {
  id: string;
  userId: string;
  role: SandboxCollaboratorRole;
  user: {
    id: string;
    email: string | null;
    displayName: string | null;
  };
}

export interface Sandbox {
  id: string;
  sandboxId: string;
  name: string;
  description: string | null;
  fhirVersion: 'R4' | 'R4B' | 'R5';
  partitionId: number;
  allowOpenAccess: boolean;
  visibility: 'PUBLIC' | 'PRIVATE';
  createdByUserId: string;
  createdByUser?: {
    id: string;
    email: string | null;
    displayName: string | null;
  };
  collaborators?: SandboxCollaborator[];
  applications?: unknown[];
  launchScenarios?: unknown[];
  personas?: unknown[];
  cdsEndpoints?: unknown[];
  _count?: {
    applications?: number;
    launchScenarios: number;
    personas: number;
  };
  lastAccessedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  seedJob?: SandboxSeedJob | null;
}

@Injectable({
  providedIn: 'root',
})
export class SandboxService {
  private readonly http = inject(HttpClient);

  private readonly sandboxesState = signal<Sandbox[]>([]);
  private readonly activeSandboxState = signal<Sandbox | null>(null);
  private readonly loadingState = signal<boolean>(false);

  public readonly sandboxes = this.sandboxesState.asReadonly();
  public readonly activeSandbox = this.activeSandboxState.asReadonly();
  public readonly loading = this.loadingState.asReadonly();

  public getSandboxes(): Observable<{ sandboxes: Sandbox[] }> {
    this.loadingState.set(true);
    return this.http.get<{ sandboxes: Sandbox[] }>('/api/sandboxes').pipe(
      tap({
        next: (res) => {
          this.sandboxesState.set(res?.sandboxes || []);
          this.syncActiveSandbox(res?.sandboxes || []);
          this.loadingState.set(false);
        },
        error: () => {
          this.sandboxesState.set([]);
          this.activeSandboxState.set(null);
          this.loadingState.set(false);
        },
      }),
    );
  }

  public getSandbox(sandboxId: string): Observable<{ sandbox: Sandbox }> {
    return this.http.get<{ sandbox: Sandbox }>(`/api/sandboxes/${sandboxId}`);
  }

  public checkSlugAvailability(slug: string): Observable<{ available: boolean; slug: string; reason?: string }> {
    return this.http.get<{ available: boolean; slug: string; reason?: string }>('/api/sandboxes/check-availability', {
      params: { slug },
    });
  }

  public createSandbox(data: {
    sandboxId: string;
    name: string;
    description?: string;
    fhirVersion?: 'R4' | 'R4B' | 'R5';
    allowOpenAccess?: boolean;
    visibility?: 'PUBLIC' | 'PRIVATE';
    seedData?: boolean;
  }): Observable<{ sandbox: Sandbox; seedJob: SandboxSeedJob | null }> {
    return this.http.post<{ sandbox: Sandbox; seedJob: SandboxSeedJob | null }>('/api/sandboxes', data);
  }

  public updateSandbox(
    sandboxId: string,
    data: {
      name?: string;
      description?: string;
      allowOpenAccess?: boolean;
      visibility?: 'PUBLIC' | 'PRIVATE';
    },
  ): Observable<{ sandbox: Sandbox }> {
    return this.http.put<{ sandbox: Sandbox }>(`/api/sandboxes/${sandboxId}`, data);
  }

  public resetSandbox(sandboxId: string): Observable<{ message: string }> {
    return this.http.post<{ message: string }>(`/api/sandboxes/${sandboxId}/reset`, {});
  }

  public deleteSandbox(sandboxId: string): Observable<{ message: string; job?: { id: string } }> {
    return this.http.delete<{ message: string; job?: { id: string } }>(`/api/sandboxes/${sandboxId}`);
  }

  public addCollaborator(
    sandboxId: string,
    email: string,
    role: Exclude<SandboxCollaboratorRole, 'OWNER'> = 'READ_WRITE',
  ): Observable<{ collaborator: SandboxCollaborator }> {
    return this.http.post<{ collaborator: SandboxCollaborator }>(`/api/sandboxes/${sandboxId}/collaborators`, {
      email,
      role,
    });
  }

  public removeCollaborator(sandboxId: string, userId: string): Observable<{ message: string }> {
    return this.http.delete<{ message: string }>(
      `/api/sandboxes/${sandboxId}/collaborators/${userId}`,
    );
  }

  public getSeedJob(sandboxId: string): Observable<{ seedJob: SandboxSeedJob | null }> {
    return this.http.get<{ seedJob: SandboxSeedJob | null }>(`/api/sandboxes/${sandboxId}/seed-job`);
  }

  public seedSandbox(sandboxId: string): Observable<{ seedJob: SandboxSeedJob }> {
    return this.http.post<{ seedJob: SandboxSeedJob }>(`/api/sandboxes/${sandboxId}/seed`, {});
  }

  public updateSandboxSeedJob(sandboxId: string, seedJob: SandboxSeedJob | null): void {
    let updatedSandbox: Sandbox | null = null;
    this.sandboxesState.update((sandboxes) =>
      sandboxes.map((sandbox) => {
        if (sandbox.sandboxId !== sandboxId) return sandbox;
        if (JSON.stringify(sandbox.seedJob ?? null) === JSON.stringify(seedJob ?? null)) {
          updatedSandbox = sandbox;
          return sandbox;
        }
        updatedSandbox = { ...sandbox, seedJob };
        return updatedSandbox;
      }),
    );
    const active = this.activeSandboxState();
    if (active?.sandboxId === sandboxId) {
      this.activeSandboxState.set(updatedSandbox ?? { ...active, seedJob });
    }
  }

  public recordAccess(sandboxId: string): Observable<{ message: string }> {
    return this.http.post<{ message: string }>(`/api/sandboxes/${sandboxId}/access`, {});
  }

  public selectSandbox(sandbox: Sandbox | string | null): void {
    if (!sandbox) {
      this.activeSandboxState.set(null);
      localStorage.removeItem('activeSandboxId');
      return;
    }

    let targetId = '';
    if (typeof sandbox === 'string') {
      targetId = sandbox;
      const match = this.sandboxesState().find((s) => s.sandboxId === sandbox);
      if (match) {
        this.activeSandboxState.set(match);
        localStorage.setItem('activeSandboxId', match.sandboxId);
      }
    } else {
      targetId = sandbox.sandboxId;
      this.activeSandboxState.set(sandbox);
      localStorage.setItem('activeSandboxId', sandbox.sandboxId);
    }

    if (targetId) {
      this.recordAccess(targetId).subscribe({ error: () => {} });
    }
  }

  private syncActiveSandbox(sandboxes: Sandbox[]): void {
    if (sandboxes.length === 0) {
      this.activeSandboxState.set(null);
      return;
    }

    const current = this.activeSandboxState();
    const savedId = localStorage.getItem('activeSandboxId');

    if (current) {
      const stillExists = sandboxes.find((s) => s.sandboxId === current.sandboxId);
      if (stillExists) {
        this.activeSandboxState.set(stillExists);
        return;
      }
    }

    if (savedId) {
      const found = sandboxes.find((s) => s.sandboxId === savedId);
      if (found) {
        this.activeSandboxState.set(found);
        return;
      }
    }

    this.activeSandboxState.set(sandboxes[0]);
    localStorage.setItem('activeSandboxId', sandboxes[0].sandboxId);
  }
}
