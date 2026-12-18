// Author: Preston Lee

import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import type { CdsHookCard, CdsHookSystemAction, CdsServiceDefinition } from '@fhir-studio/core';

export interface CdsEndpoint {
  id: string;
  sandboxId: string;
  name: string;
  url: string;
  servicesJson: CdsServiceDefinition[];
  createdAt: string;
  updatedAt: string;
}

@Injectable({
  providedIn: 'root',
})
export class CdsHooksService {
  private readonly http = inject(HttpClient);

  public getEndpoints(sandboxId: string): Observable<{ endpoints: CdsEndpoint[] }> {
    return this.http.get<{ endpoints: CdsEndpoint[] }>(
      `/api/sandboxes/${sandboxId}/cds-services`,
    );
  }

  public invokeHookProxy(
    sandboxId: string,
    payload: {
      serviceUrl: string;
      hook: string;
      hookInstance: string;
      context: Record<string, unknown>;
      prefetch?: Record<string, unknown>;
      prefetchTemplates?: Record<string, string>;
    },
  ): Observable<{ cards: CdsHookCard[]; systemActions?: CdsHookSystemAction[] }> {
    return this.http.post<{ cards: CdsHookCard[]; systemActions?: CdsHookSystemAction[] }>(
      `/api/sandboxes/${sandboxId}/cds-services/proxy`,
      payload,
    );
  }

}
