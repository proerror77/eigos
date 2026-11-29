import { z } from 'zod';

export const provisionScenarioEvaluationsSchema = z.strictObject({
  requestId: z.string().min(1).max(160),
  namespace: z.string().regex(/^[a-z0-9-]{1,40}$/).default('eigos-default'),
  runNow: z.boolean().default(false),
});

export type ProvisionScenarioEvaluationsInput = z.output<typeof provisionScenarioEvaluationsSchema>;

export const provisionEigosAutomationsSchema = z.strictObject({
  reviewers: z.array(z.string().min(1).max(200)).min(1).max(10).optional(),
  includeSandbox: z.boolean().default(false),
  publishWorkflows: z.boolean().default(true),
});

export type ProvisionEigosAutomationsInput = z.output<typeof provisionEigosAutomationsSchema>;
