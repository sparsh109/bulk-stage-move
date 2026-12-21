import type { OpportunityRow } from '@bulk/shared';

/** API representation of an opportunity (money stays a string; times are UTC ISO). */
export interface OpportunityView {
  id: string;
  workspaceId: string;
  name: string;
  value: string;
  status: string;
  ownerId: string;
  stage: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export function toOpportunityView(r: OpportunityRow): OpportunityView {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    name: r.name,
    value: r.value,
    status: r.status,
    ownerId: r.owner_id,
    stage: r.stage,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
