import type { OpportunityStatus, Stage } from './stage.rules';

/** opportunities row as returned by pg (numeric → string, bigint → number; see repositories/db.ts). */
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

export interface NewOpportunity {
  workspaceId: string;
  name: string;
  /** canonical money string ("1250.00") */
  value: string;
  status: OpportunityStatus;
  ownerId: string;
  stage: Stage;
}
