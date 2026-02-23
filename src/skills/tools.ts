/**
 * src/skills/tools.ts
 *
 * Agent-facing tools for skill management.
 *
 * Tools:
 *   - skill_list:     List installed skills and their status
 *   - skill_search:   Search installed skills by keyword
 *   - skill_install:  Install a skill from a local path
 *   - skill_uninstall: Remove a skill
 *   - skill_enable:   Enable a disabled/quarantined skill
 *   - skill_disable:  Disable an active skill
 *   - skill_info:     Get detailed info about a skill
 */

import type { ToolDefinition, ToolResult, ToolContext } from '../tools/types.js';
import type { SkillLoader } from './loader.js';

export function createSkillTools(skillLoader: SkillLoader): ToolDefinition[] {
  return [
    // ─── skill_list ─────────────────────────────────────────────────────────
    {
      name: 'skill_list',
      description:
        'List all installed skills with their status (active/disabled/quarantined), version, and type.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            description: 'Filter by status: active, disabled, quarantined. Omit to list all.',
            enum: ['active', 'disabled', 'quarantined'],
          },
        },
        required: [],
      },
      handler: async (params: Record<string, unknown>): Promise<ToolResult> => {
        let skills = skillLoader.listInstalled();
        const statusFilter = params.status as string | undefined;

        if (statusFilter) {
          skills = skills.filter((s) => s.status === statusFilter);
        }

        if (skills.length === 0) {
          return {
            status: 'success',
            data: statusFilter
              ? `No ${statusFilter} skills installed.`
              : 'No skills installed.',
          };
        }

        const lines = skills.map((s) => {
          const manifest = skillLoader.getManifest(s.id);
          const desc = manifest?.description ?? '';
          const type = manifest?.type ?? 'unknown';
          const autoLoad = manifest?.autoLoad ?? 'manual';
          return `${s.id} v${s.version} [${s.status}] (${type}, ${autoLoad}) — ${desc}`;
        });

        return { status: 'success', data: lines.join('\n') };
      },
    },

    // ─── skill_search ───────────────────────────────────────────────────────
    {
      name: 'skill_search',
      description:
        'Search installed skills by keyword. Matches against skill ID, description, tags, and keywords.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search query',
          },
        },
        required: ['query'],
      },
      handler: async (params: Record<string, unknown>): Promise<ToolResult> => {
        const query = (params.query as string).toLowerCase();
        const results: string[] = [];

        for (const installed of skillLoader.listInstalled()) {
          const manifest = skillLoader.getManifest(installed.id);
          if (!manifest) continue;

          const searchable = [
            manifest.id,
            manifest.description,
            ...(manifest.keywords ?? []),
            ...(manifest.tags ?? []),
          ]
            .join(' ')
            .toLowerCase();

          if (searchable.includes(query)) {
            results.push(
              `${manifest.id} v${manifest.version} [${installed.status}] — ${manifest.description}`,
            );
          }
        }

        return {
          status: 'success',
          data: results.length > 0 ? results.join('\n') : `No skills matching "${query}"`,
        };
      },
    },

    // ─── skill_install ──────────────────────────────────────────────────────
    {
      name: 'skill_install',
      description:
        'Install a skill from a local directory path. The directory must contain a skill.js manifest. ' +
        'Use status "quarantined" to install without activating (pending review).',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path to the skill directory containing skill.js',
          },
          status: {
            type: 'string',
            description: 'Force a specific status. If omitted, status is determined by security review.',
            enum: ['active', 'quarantined'],
          },
          skipReview: {
            type: 'boolean',
            description: 'Skip security review (for pre-reviewed skills from eta-skills repo). Default: false.',
          },
        },
        required: ['path'],
      },
      handler: async (params: Record<string, unknown>): Promise<ToolResult> => {
        const skillPath = params.path as string;
        const status = params.status as 'active' | 'quarantined' | undefined;
        const skipReview = params.skipReview as boolean | undefined;

        try {
          const installed = await skillLoader.install(skillPath, status, { skipReview });
          const reviewInfo = installed.review
            ? ` — review: ${installed.review.risk}`
            : skipReview ? ' — review: skipped' : '';
          return {
            status: 'success',
            data: `Installed skill '${installed.id}' v${installed.version} (${installed.status})${reviewInfo}`,
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: 'error', error: msg };
        }
      },
    },

    // ─── skill_uninstall ────────────────────────────────────────────────────
    {
      name: 'skill_uninstall',
      description: 'Uninstall a skill — removes from registry and deletes files.',
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Skill ID to uninstall',
          },
        },
        required: ['id'],
      },
      handler: async (params: Record<string, unknown>): Promise<ToolResult> => {
        const id = params.id as string;
        try {
          skillLoader.uninstall(id);
          return { status: 'success', data: `Uninstalled skill '${id}'` };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: 'error', error: msg };
        }
      },
    },

    // ─── skill_enable ───────────────────────────────────────────────────────
    {
      name: 'skill_enable',
      description: 'Enable a disabled or quarantined skill.',
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Skill ID to enable',
          },
        },
        required: ['id'],
      },
      handler: async (params: Record<string, unknown>): Promise<ToolResult> => {
        const id = params.id as string;
        try {
          skillLoader.setStatus(id, 'active');
          return { status: 'success', data: `Skill '${id}' enabled` };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: 'error', error: msg };
        }
      },
    },

    // ─── skill_disable ──────────────────────────────────────────────────────
    {
      name: 'skill_disable',
      description: 'Disable an active skill without uninstalling it.',
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Skill ID to disable',
          },
        },
        required: ['id'],
      },
      handler: async (params: Record<string, unknown>): Promise<ToolResult> => {
        const id = params.id as string;
        try {
          skillLoader.setStatus(id, 'disabled');
          return { status: 'success', data: `Skill '${id}' disabled` };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: 'error', error: msg };
        }
      },
    },

    // ─── skill_info ─────────────────────────────────────────────────────────
    {
      name: 'skill_info',
      description: 'Get detailed information about an installed skill including manifest, review status, and permissions.',
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Skill ID to inspect',
          },
        },
        required: ['id'],
      },
      handler: async (params: Record<string, unknown>): Promise<ToolResult> => {
        const id = params.id as string;
        const installed = skillLoader.listInstalled().find((s) => s.id === id);
        if (!installed) {
          return { status: 'error', error: `Skill '${id}' not installed` };
        }

        const manifest = skillLoader.getManifest(id);
        const lines: string[] = [
          `# ${id} v${installed.version}`,
          `Status: ${installed.status}`,
          `Installed: ${installed.installedAt}`,
          `Path: ${installed.path}`,
        ];

        if (manifest) {
          lines.push(`Type: ${manifest.type}`);
          lines.push(`AutoLoad: ${manifest.autoLoad}`);
          lines.push(`Description: ${manifest.description}`);
          if (manifest.keywords?.length) {
            lines.push(`Keywords: ${manifest.keywords.join(', ')}`);
          }
          if (manifest.permissions) {
            const p = manifest.permissions;
            if (p.network?.length) lines.push(`Network: ${p.network.join(', ')}`);
            if (p.files?.length) lines.push(`Files: ${p.files.join(', ')}`);
            if (p.env?.length) lines.push(`Env: ${p.env.join(', ')}`);
            if (p.tools?.length) lines.push(`Tools: ${p.tools.join(', ')}`);
          }
          if (manifest.tools?.length) {
            lines.push(`Provided tools: ${manifest.tools.map((t) => t.name).join(', ')}`);
          }
        }

        if (installed.review) {
          const r = installed.review;
          lines.push(`\nReview: ${r.risk} (${r.reviewedAt})`);
          if (r.humanApproved) lines.push(`Approved by: ${r.approvedBy}`);
          lines.push(`Findings:\n${r.findings}`);
        }

        return { status: 'success', data: lines.join('\n') };
      },
    },
  ];
}
