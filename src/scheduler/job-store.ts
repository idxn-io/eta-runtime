/**
 * src/scheduler/job-store.ts
 *
 * JobStore — file-based persistence for cron job definitions and run history.
 *
 * Storage layout:
 *   <schedulerDir>/
 *     jobs.json          — Array of CronJobDefinition (full rewrite on mutation)
 *     runs/
 *       <jobId>.jsonl    — One JobRun JSON object per line (append-only)
 *
 * Design:
 * - jobs.json is small (dozens of jobs at most), so full rewrite is fine.
 *   Atomic write via tmp file + rename prevents partial writes from corrupting state.
 * - JSONL run files are append-only — each run is one line.
 *   updateRun() rewrites the file by scanning and patching the matching entry.
 * - Missing files/directories are created on first access.
 * - No caching — reads are disk-backed. For the scheduler's hot path (tick loop),
 *   the caller (Scheduler) holds the in-memory job list.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { CronJobDefinition, JobRun } from './types.js';

export class JobStore {
  private readonly jobsPath: string;
  private readonly runsDir: string;

  constructor(private readonly schedulerDir: string) {
    this.jobsPath = path.join(schedulerDir, 'jobs.json');
    this.runsDir = path.join(schedulerDir, 'runs');
    this.ensureDirectories();
  }

  // ─── Job CRUD ──────────────────────────────────────────────────────────────

  /**
   * List all job definitions.
   * @param includeDisabled  When false (default), only enabled jobs are returned.
   */
  list(includeDisabled = false): CronJobDefinition[] {
    const jobs = this.readJobs();
    return includeDisabled ? jobs : jobs.filter((j) => j.enabled);
  }

  /**
   * Get a single job by ID. Returns undefined if not found.
   */
  get(jobId: string): CronJobDefinition | undefined {
    return this.readJobs().find((j) => j.id === jobId);
  }

  /**
   * Add a new job definition. Throws if a job with the same ID already exists.
   */
  add(job: CronJobDefinition): void {
    const jobs = this.readJobs();
    if (jobs.some((j) => j.id === job.id)) {
      throw new Error(`JobStore: job with id '${job.id}' already exists`);
    }
    jobs.push(job);
    this.writeJobs(jobs);
  }

  /**
   * Patch an existing job. Throws if not found.
   */
  update(jobId: string, patch: Partial<CronJobDefinition>): void {
    const jobs = this.readJobs();
    const idx = jobs.findIndex((j) => j.id === jobId);
    if (idx === -1) {
      throw new Error(`JobStore: job '${jobId}' not found`);
    }
    jobs[idx] = { ...jobs[idx]!, ...patch, id: jobId };
    this.writeJobs(jobs);
  }

  /**
   * Remove a job by ID. No-op if not found (idempotent).
   */
  remove(jobId: string): void {
    const jobs = this.readJobs();
    const filtered = jobs.filter((j) => j.id !== jobId);
    this.writeJobs(filtered);
  }

  // ─── Run History ───────────────────────────────────────────────────────────

  /**
   * Append a new run record to the job's JSONL file.
   */
  addRun(run: JobRun): void {
    const runPath = this.runPath(run.jobId);
    const line = JSON.stringify(run) + '\n';
    fs.appendFileSync(runPath, line, 'utf-8');
  }

  /**
   * Retrieve run history for a job, newest-first.
   * @param limit  Max runs to return. Defaults to all.
   */
  getRuns(jobId: string, limit?: number): JobRun[] {
    const runPath = this.runPath(jobId);
    if (!fs.existsSync(runPath)) return [];

    const content = fs.readFileSync(runPath, 'utf-8');
    const lines = content.split('\n').filter((l) => l.trim().length > 0);

    const runs: JobRun[] = [];
    for (const line of lines) {
      try {
        runs.push(JSON.parse(line) as JobRun);
      } catch {
        // Corrupted line — skip
      }
    }

    // Newest first
    runs.sort((a, b) => b.startedAt - a.startedAt);

    return limit !== undefined ? runs.slice(0, limit) : runs;
  }

  /**
   * Update an existing run record (e.g. to mark it completed or failed).
   * Rewrites the JSONL file with the patched entry. O(n) but run files are small.
   */
  updateRun(runId: string, patch: Partial<JobRun>): void {
    // Find which job this run belongs to — scan all JSONL files
    const runFiles = fs.readdirSync(this.runsDir).filter((f) => f.endsWith('.jsonl'));

    for (const file of runFiles) {
      const filePath = path.join(this.runsDir, file);
      const content = fs.readFileSync(filePath, 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim().length > 0);

      let found = false;
      const updated = lines.map((line) => {
        try {
          const run = JSON.parse(line) as JobRun;
          if (run.id === runId) {
            found = true;
            return JSON.stringify({ ...run, ...patch, id: runId });
          }
        } catch {
          // Leave corrupted lines as-is
        }
        return line;
      });

      if (found) {
        fs.writeFileSync(filePath, updated.join('\n') + '\n', 'utf-8');
        return;
      }
    }
  }

  // ─── Private Helpers ────────────────────────────────────────────────────────

  private ensureDirectories(): void {
    fs.mkdirSync(this.schedulerDir, { recursive: true });
    fs.mkdirSync(this.runsDir, { recursive: true });
  }

  private readJobs(): CronJobDefinition[] {
    if (!fs.existsSync(this.jobsPath)) return [];
    try {
      const raw = fs.readFileSync(this.jobsPath, 'utf-8');
      return JSON.parse(raw) as CronJobDefinition[];
    } catch {
      console.warn(`[JobStore] failed to parse jobs.json — returning empty list`);
      return [];
    }
  }

  /**
   * Atomic write via tmp file + rename.
   * Prevents partial writes from leaving jobs.json in a corrupted state.
   */
  private writeJobs(jobs: CronJobDefinition[]): void {
    const tmpPath = path.join(os.tmpdir(), `uorch-jobs-${Date.now()}.json.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(jobs, null, 2), 'utf-8');
    fs.renameSync(tmpPath, this.jobsPath);
  }

  private runPath(jobId: string): string {
    // Sanitize jobId for use as a filename
    const safe = jobId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.runsDir, `${safe}.jsonl`);
  }
}
