/** Fixed pipeline shared by all workspaces, in board order. */
export const STAGES = [
  'new_lead',
  'contacted',
  'qualified',
  'demo_scheduled',
  'needs_analysis',
  'proposal_sent',
  'negotiation',
  'contract_sent',
  'verbal_commit',
  'closed_won',
  'closed_lost',
  'on_hold',
] as const;
export type Stage = (typeof STAGES)[number];

export const isStage = (s: unknown): s is Stage =>
  typeof s === 'string' && (STAGES as readonly string[]).includes(s);

export const OPPORTUNITY_STATUSES = ['open', 'won', 'lost', 'abandoned'] as const;
export type OpportunityStatus = (typeof OPPORTUNITY_STATUSES)[number];
