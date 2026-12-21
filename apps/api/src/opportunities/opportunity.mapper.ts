export interface OpportunityRow {
  id: string;
  workspace_id: string;
  name: string;
  value: string;
  status: string;
  owner_id: string;
  stage: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export function toOpportunityDto(r: OpportunityRow) {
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
