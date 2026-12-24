import { z } from 'zod/v4';

export const LinkedTeamMemberSchema = z.object({
  id: z.string(),
  name: z.string(),
  projectId: z.string(),
  scope: z.object({ kind: z.enum(['global', 'personal', 'project']), projectIds: z.array(z.string()).optional() }),
  avatar: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('emoji'), value: z.string() }),
    z.object({ kind: z.literal('image'), url: z.string() }),
  ]).optional(),
});
