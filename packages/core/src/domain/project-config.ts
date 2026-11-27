import { z } from 'zod';
import { Approval, COMMAND_ID, CommandSpec, PALETTE_ID, ParamValue } from './palette';

/** Pseudo palette id of commands stored in the project file itself. */
export const PROJECT_COMMANDS = 'project';

export const PROJECT_CONFIG_FILE = '.hostbridge/project.json';

export const PaletteRef = z.object({ id: z.string().regex(PALETTE_ID), version: z.string().min(1).max(50) }).strict();
export type PaletteRef = z.infer<typeof PaletteRef>;

export const CommandOverride = z
  .object({
    approval: Approval.optional(),
    defaults: z.record(z.string(), ParamValue).optional(),
    disabled: z.boolean().optional(),
  })
  .strict();
export type CommandOverride = z.infer<typeof CommandOverride>;

/**
 * `.hostbridge/project.json`: shared with the team through git. Because the
 * project folder is writable by the agent, the daemon only ever uses the
 * version the user accepted; any other content on disk is a proposal.
 */
export const ProjectConfig = z
  .object({
    schemaVersion: z.literal(1).default(1),
    palettes: z.array(PaletteRef).max(50).default([]),
    overrides: z
      .record(z.string().regex(COMMAND_ID), CommandOverride)
      .default({}),
    /** Commands approved "always" from a command request (or written by hand); checked like palette commands. */
    commands: z.array(CommandSpec).max(100).default([]),
    mcp: z
      .object({
        /** Also expose each enabled command as its own MCP tool. */
        commandTools: z.boolean().default(false),
      })
      .strict()
      .default({ commandTools: false }),
  })
  .strict();
export type ProjectConfig = z.infer<typeof ProjectConfig>;

export const emptyProjectConfig = (): ProjectConfig => ProjectConfig.parse({});

/** Stable serialization; the file HostBridge writes is always this text. */
export function serializeProjectConfig(config: ProjectConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}
