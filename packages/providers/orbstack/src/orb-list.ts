import { z } from 'zod';

// Shape of `orbctl list --format json`. Unknown fields are ignored; fields we
// rely on for isolation decisions are validated.
const OrbMount = z
  .object({
    source: z.string(),
    destination: z.string().optional(),
    target: z.string().optional(),
  })
  .transform(({ source, destination, target }) => ({ source, destination: destination ?? target }));

const OrbMachineSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  state: z.string(),
  config: z
    .object({
      isolated: z.boolean().optional(),
      isolate_network: z.boolean().optional(),
      forward_ssh_agent: z.boolean().optional(),
      mounts: z.array(OrbMount).nullable().optional(),
    })
    .optional(),
});

export type OrbMachine = z.infer<typeof OrbMachineSchema>;

export function parseOrbList(stdout: string): OrbMachine[] {
  const text = stdout.trim();
  if (text === '' || text === 'null') return [];
  return z.array(OrbMachineSchema).parse(JSON.parse(text));
}
