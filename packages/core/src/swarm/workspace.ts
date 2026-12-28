import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { SwarmWorkspaceKind, SwarmWorkspaceLifecycle } from '@tiny-bunny/shared-contract';

import { canonicalizePathWithExistingAncestor, isSameOrSubpath } from '../data-dir.js';
import { HttpError } from '../server/validation.js';

export interface GitWorkspaceInfo {
  readonly isGit: boolean;
  readonly repoRoot?: string;
  readonly headRevision?: string;
  readonly branch?: string;
}

export interface CreatedShareWorkspace {
  readonly path: string;
  readonly repoRoot: string;
  readonly baseRevision: string;
  readonly branch: string;
}

export interface WorkspaceSafetyStatus {
  readonly exists: boolean;
  readonly dirty: boolean;
  readonly unmergedCommits: number;
  readonly retainReason?: string;
  readonly canCleanup: boolean;
}

export interface CleanupWorktreeResult {
  readonly removed: boolean;
  readonly lifecycle: SwarmWorkspaceLifecycle;
}

const MAIN_REPO_FORBIDDEN_WIN = 'H:\\Code\\tiny-bunny';

function runGit(cwd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, stdout: stdout.trim(), stderr: '' };
  } catch (error) {
    const err = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const stdout =
      typeof err.stdout === 'string'
        ? err.stdout.trim()
        : Buffer.isBuffer(err.stdout)
          ? err.stdout.toString('utf8').trim()
          : '';
    const stderr =
      typeof err.stderr === 'string'
        ? err.stderr.trim()
        : Buffer.isBuffer(err.stderr)
          ? err.stderr.toString('utf8').trim()
          : err.message ?? 'git failed';
    return { ok: false, stdout, stderr };
  }
}

/**
 * Resolves the safe root directory for Swarm `share` Git worktrees:
 * - On Windows when `H:\` exists: `H:\Worktrees` (strictly per H:\AGENTS.md — never inside `H:\Code\tiny-bunny` or `<repo>/.worktrees`).
 * - Otherwise: `<os.tmpdir()>/tiny-bunny-worktrees`.
 */
export function resolveSwarmWorktreeBaseRoot(explicitOverride?: string): string {
  const base =
    explicitOverride?.trim() ||
    process.env.TINY_BUNNY_SWARM_WORKTREE_ROOT?.trim() ||
    (process.platform === 'win32' && existsSync('H:\\')
      ? 'H:\\Worktrees'
      : path.join(tmpdir(), 'tiny-bunny-worktrees'));

  const resolved = canonicalizePathWithExistingAncestor(base);
  if (process.platform === 'win32' && isSameOrSubpath(resolved, MAIN_REPO_FORBIDDEN_WIN)) {
    throw new HttpError(
      400,
      'FORBIDDEN_WORKTREE_ROOT',
      `Refusing to place Swarm worktrees inside ${MAIN_REPO_FORBIDDEN_WIN} (${resolved}).`,
    );
  }
  return resolved;
}

export function inspectGitWorkspace(dirPath: string): GitWorkspaceInfo {
  const resolved = canonicalizePathWithExistingAncestor(dirPath);
  if (!existsSync(resolved)) {
    return { isGit: false };
  }
  try {
    if (!statSync(resolved).isDirectory()) {
      return { isGit: false };
    }
  } catch {
    return { isGit: false };
  }
  const top = runGit(resolved, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout) {
    return { isGit: false };
  }
  const head = runGit(resolved, ['rev-parse', 'HEAD']);
  const branch = runGit(resolved, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return {
    isGit: true,
    repoRoot: canonicalizePathWithExistingAncestor(top.stdout),
    ...(head.ok && head.stdout ? { headRevision: head.stdout } : {}),
    ...(branch.ok && branch.stdout ? { branch: branch.stdout } : {}),
  };
}

function sanitizeSlug(raw: string, maxLen: number): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, maxLen);
  return slug || 'member';
}

export class SwarmWorkspaceManager {
  private readonly worktreeBaseRootOverride?: string;

  constructor(options: { readonly worktreeBaseRoot?: string } = {}) {
    this.worktreeBaseRootOverride = options.worktreeBaseRoot;
  }

  getWorktreeBaseRoot(): string {
    return resolveSwarmWorktreeBaseRoot(this.worktreeBaseRootOverride);
  }

  /**
   * Provisions an isolated Git worktree (`workspace: 'share'`) outside the source repository.
   * Honestly refuses non-Git directories (never silently downgrades to shared write) and NEVER creates
   * `node_modules` junctions or symlinks.
   */
  createShareWorktree(input: {
    readonly swarmId: string;
    readonly memberName: string;
    readonly sourcePath: string;
  }): CreatedShareWorkspace {
    const git = inspectGitWorkspace(input.sourcePath);
    if (!git.isGit || !git.repoRoot) {
      throw new HttpError(
        400,
        'WORKSPACE_NOT_GIT',
        `Cannot create workspace="share" worktree for "${input.memberName}": "${input.sourcePath}" is not a Git repository. Use workspace="inherit" or initialize Git first.`,
      );
    }
    if (!git.headRevision) {
      throw new HttpError(
        400,
        'WORKSPACE_NO_COMMITS',
        `Cannot create workspace="share" worktree for "${input.memberName}": Git repository at "${git.repoRoot}" has no committed HEAD revision.`,
      );
    }

    const baseRoot = this.getWorktreeBaseRoot();
    mkdirSync(baseRoot, { recursive: true });

    const shortSwarm = sanitizeSlug(input.swarmId.replace(/^swarm-/u, ''), 8);
    const shortMember = sanitizeSlug(input.memberName, 20);
    let candidateDir = path.join(baseRoot, `swarm-${shortSwarm}-${shortMember}`);
    let branchName = `swarm/${shortSwarm}/${shortMember}`;

    if (existsSync(candidateDir)) {
      const suffix = randomBytes(3).toString('hex');
      candidateDir = path.join(baseRoot, `swarm-${shortSwarm}-${shortMember}-${suffix}`);
      branchName = `swarm/${shortSwarm}/${shortMember}-${suffix}`;
    } else {
      const branchCheck = runGit(git.repoRoot, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${branchName}`,
      ]);
      if (branchCheck.ok) {
        const suffix = randomBytes(3).toString('hex');
        branchName = `swarm/${shortSwarm}/${shortMember}-${suffix}`;
      }
    }

    const resolvedTarget = canonicalizePathWithExistingAncestor(candidateDir);
    if (isSameOrSubpath(resolvedTarget, git.repoRoot)) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_LOCATION',
        `Refusing to create worktree "${resolvedTarget}" inside source repository "${git.repoRoot}".`,
      );
    }
    if (process.platform === 'win32' && isSameOrSubpath(resolvedTarget, MAIN_REPO_FORBIDDEN_WIN)) {
      throw new HttpError(
        400,
        'FORBIDDEN_WORKTREE_LOCATION',
        `Refusing to create worktree inside ${MAIN_REPO_FORBIDDEN_WIN}.`,
      );
    }

    const added = runGit(git.repoRoot, [
      'worktree',
      'add',
      '-b',
      branchName,
      resolvedTarget,
      git.headRevision,
    ]);
    if (!added.ok) {
      throw new HttpError(
        500,
        'WORKTREE_CREATE_FAILED',
        `Failed to create Git worktree at "${resolvedTarget}": ${added.stderr}`,
      );
    }

    return {
      path: resolvedTarget,
      repoRoot: git.repoRoot,
      baseRevision: git.headRevision,
      branch: branchName,
    };
  }

  /**
   * Inspects uncommitted changes and unmerged commits on a workspace so kill/cleanup decisions
   * never silently destroy worker code.
   */
  inspectSafety(input: {
    readonly kind: SwarmWorkspaceKind;
    readonly path: string;
    readonly baseRevision?: string;
    readonly lifecycle: SwarmWorkspaceLifecycle;
    readonly hasActiveOwner: boolean;
  }): WorkspaceSafetyStatus {
    if (input.kind !== 'share') {
      return {
        exists: existsSync(input.path),
        dirty: false,
        unmergedCommits: 0,
        canCleanup: false,
      };
    }
    if (input.lifecycle === 'cleaned') {
      return {
        exists: existsSync(input.path),
        dirty: false,
        unmergedCommits: 0,
        canCleanup: false,
      };
    }

    const exists = existsSync(input.path);
    if (!exists) {
      return {
        exists: false,
        dirty: false,
        unmergedCommits: 0,
        canCleanup: !input.hasActiveOwner,
      };
    }

    const status = runGit(input.path, ['status', '--porcelain']);
    const dirty = status.ok && status.stdout.length > 0;

    let unmergedCommits = 0;
    if (input.baseRevision) {
      const ahead = runGit(input.path, ['rev-list', '--count', `${input.baseRevision}..HEAD`]);
      if (ahead.ok) {
        const parsed = Number.parseInt(ahead.stdout, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          unmergedCommits = parsed;
        }
      }
    }

    const reasons: string[] = [];
    if (dirty) reasons.push('uncommitted changes');
    if (unmergedCommits > 0) reasons.push(`${unmergedCommits} unmerged commit(s)`);

    let retainReason: string | undefined;
    if (input.lifecycle === 'retained') {
      retainReason =
        reasons.length > 0
          ? `Retained for safety: ${reasons.join(' and ')} present.`
          : 'Member terminated; worktree is clean and ready for cleanup.';
    } else if (reasons.length > 0) {
      retainReason = `Contains ${reasons.join(' and ')}.`;
    }

    return {
      exists,
      dirty,
      unmergedCommits,
      ...(retainReason ? { retainReason } : {}),
      canCleanup: !input.hasActiveOwner,
    };
  }

  /**
   * Explicitly removes a `share` worktree once no active member owns it.
   * Refuses deletion when dirty or unmerged commits exist unless `force: true` is explicitly passed.
   */
  cleanupShareWorktree(input: {
    readonly kind: SwarmWorkspaceKind;
    readonly path: string;
    readonly sourcePath: string;
    readonly baseRevision?: string;
    readonly branch?: string;
    readonly lifecycle: SwarmWorkspaceLifecycle;
    readonly hasActiveOwner: boolean;
    readonly force?: boolean;
  }): CleanupWorktreeResult {
    if (input.kind !== 'share') {
      throw new HttpError(
        400,
        'WORKSPACE_CLEANUP_FORBIDDEN',
        'Only isolated "share" Git worktrees can be cleaned up; inherited root workspaces are never deleted.',
      );
    }
    if (input.hasActiveOwner) {
      throw new HttpError(
        409,
        'WORKSPACE_IN_USE',
        'Cannot clean up a workspace while an active (non-killed) member still owns it.',
      );
    }
    if (input.lifecycle === 'cleaned') {
      return { removed: false, lifecycle: 'cleaned' };
    }

    const safety = this.inspectSafety({
      kind: input.kind,
      path: input.path,
      baseRevision: input.baseRevision,
      lifecycle: input.lifecycle,
      hasActiveOwner: false,
    });

    if ((safety.dirty || safety.unmergedCommits > 0) && !input.force) {
      throw new HttpError(
        409,
        'WORKSPACE_HAS_UNMERGED_WORK',
        `Refusing to remove worktree "${input.path}": ${safety.retainReason ?? 'uncommitted or unmerged work detected'}. Pass force=true after reviewing or landing your changes.`,
      );
    }

    const sourceGit = inspectGitWorkspace(input.sourcePath);
    const repoRoot = sourceGit.repoRoot ?? input.sourcePath;

    if (existsSync(input.path)) {
      const removeArgs = input.force
        ? ['worktree', 'remove', '--force', input.path]
        : ['worktree', 'remove', input.path];
      const removed = runGit(repoRoot, removeArgs);
      if (!removed.ok) {
        throw new HttpError(
          500,
          'WORKTREE_CLEANUP_FAILED',
          `Failed to remove Git worktree "${input.path}": ${removed.stderr}`,
        );
      }
    } else if (sourceGit.isGit) {
      runGit(repoRoot, ['worktree', 'prune']);
    }

    if (input.branch && sourceGit.isGit) {
      runGit(repoRoot, ['branch', input.force ? '-D' : '-d', input.branch]);
    }

    return { removed: true, lifecycle: 'cleaned' };
  }
}
