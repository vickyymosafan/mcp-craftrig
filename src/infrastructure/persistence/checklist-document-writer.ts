import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { ConventionalCommitArtifact } from '../../domain/conventional-commit.js';
import type { WorkingTreeChanges } from '../../domain/ports.js';
import type { FinalFileSyncAudit } from '../../application/final-file-sync-audit.js';
import type { TaskService } from '../../application/task-service.js';
import type { WorkspaceGuard } from '../security/workspace-guard.js';
import { writeFileAtomicIfChanged } from './atomic-file-writer.js';

const markdownCell = (value: string): string => value.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').trim();

export interface ChecklistPrecomputedArtifacts {
  conventionalCommit?: ConventionalCommitArtifact;
  fileSyncAudit?: FinalFileSyncAudit;
  preloadedWorkingTree?: WorkingTreeChanges;
}

export class ChecklistDocumentWriter {
  constructor(private readonly tasks: TaskService, private readonly guard: WorkspaceGuard) {}

  async write(planId: string, precomputed?: ChecklistPrecomputedArtifacts): Promise<string> {
    const { plan, tasks, checkpoints, evidence, fileLocks } = await this.tasks.getPlanChecklistBundle(planId);
    const directory = await this.guard.ensureEvidenceDirectory('.craftrig/checklists');
    const target = path.join(directory, `${planId}.md`);

    try {
      const existing = await lstat(target);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error('Generated checklist target must be a regular file, not a symlink or directory.');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const lines = [
      `# Verification Checklist: ${markdownCell(plan.title)}`,
      '',
      `- Plan ID: \`${plan.id}\``,
      `- Updated: ${plan.updatedAt}`,
      `- Request: ${markdownCell(plan.request)}`,
      `- Repair iterations: ${plan.repairIterations}/${plan.maxRepairIterations}`,
      '',
      '## Execution tasks',
      '',
      '| Task | Role | Claimed by | Owned paths | Status | Evidence | Failure / Block reason |',
      '|---|---|---|---|---|---|---|'
    ];

    for (const task of tasks) {
      const evidenceIds = task.evidenceIds.map(id => `\`${id}\``).join(', ') || 'None';
      const ownedPaths = (task.ownedPaths ?? []).map(p => `\`${markdownCell(p)}\``).join(', ') || 'Unassigned';
      const claimedBy = task.claimedBy ? markdownCell(task.claimedBy) : 'Unclaimed';
      lines.push(`| ${markdownCell(task.title)} | ${markdownCell(task.ownerRole)} | ${claimedBy} | ${ownedPaths} | ${task.status.toUpperCase()} | ${evidenceIds} | ${markdownCell(task.failureReason ?? '')} |`);
    }

    lines.push('', '## Active file locks', '', '| Path | Agent | Task ID | Acquired |', '|---|---|---|---|');
    if (fileLocks.length === 0) lines.push('| None | | No active file locks | |');
    for (const lock of fileLocks) {
      lines.push(`| \`${markdownCell(lock.path)}\` | ${markdownCell(lock.agentId)} | \`${lock.taskId}\` | ${lock.acquiredAt} |`);
    }

    lines.push('', '## Quality checkpoints', '', '| Quality dimension | Required | Status | Evidence IDs | Reason |', '|---|---:|---|---|---|');
    for (const item of checkpoints) {
      const evidenceIds = item.evidenceIds.map(id => `\`${id}\``).join(', ') || 'None';
      lines.push(`| ${markdownCell(item.title)} | ${item.required ? 'Yes' : 'No'} | ${item.status.toUpperCase()} | ${evidenceIds} | ${markdownCell(item.reason ?? '')} |`);
    }

    lines.push('', '## Evidence register', '', '| Evidence ID | Kind | Title | Path / URI | Created by |', '|---|---|---|---|---|');
    if (evidence.length === 0) lines.push('| None | | No evidence recorded | | |');
    for (const item of evidence) {
      const location = item.path ?? item.uri ?? 'Not linked';
      lines.push(`| \`${item.id}\` | ${item.kind} | ${markdownCell(item.title)} | ${markdownCell(location)} | ${markdownCell(item.createdBy)} |`);
    }

    const allTasksCompleted = tasks.length > 0 && tasks.every(t => t.status === 'completed');
    if (allTasksCompleted) {
      const finalArtifacts =
        precomputed?.conventionalCommit && precomputed?.fileSyncAudit
          ? { conventionalCommit: precomputed.conventionalCommit, fileSyncAudit: precomputed.fileSyncAudit }
          : await this.tasks.buildPlanFinalArtifacts(planId, precomputed?.preloadedWorkingTree);
      const { conventionalCommit: commit, fileSyncAudit: syncAudit } = finalArtifacts;

      if (syncAudit.files.length > 0) {
        lines.push('', '## Verified Disk Files (Do Not Overwrite Stale Editor Tabs)', '', '| File | Status | Size (B) | SHA-256 |', '|---|---|---:|---|');
        for (const f of syncAudit.files.slice(0, 20)) {
          lines.push(`| \`${markdownCell(f.path)}\` | ${f.status} | ${f.sizeBytes} | \`${f.sha256Short ?? 'n/a'}\` |`);
        }
        lines.push('', `> ${syncAudit.editorSyncGuidance}`);
      }
      lines.push(
        '',
        '## Conventional Commit (No Push)',
        '',
        '```text',
        commit.fullMessage,
        '```',
        '',
        `> Policy: ${commit.pushPolicy}`
      );
    }

    lines.push('', 'This document is generated by Craftrig MCP. Do not edit manually. Update task and checkpoint states through MCP tools.', '');

    await writeFileAtomicIfChanged(target, lines.join('\n'), { mode: 0o600, skipIfUnchanged: true });

    return path.relative(this.guard.root, target);
  }
}
