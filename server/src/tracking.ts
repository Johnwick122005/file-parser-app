/** Cross-process Redis-backed pipeline tracking, worker metrics, and log buffer. */
import { redisConnection } from './queue.js';

export type StageStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface PipelineStage {
  key: string;
  label: string;
  icon: string;
  status: StageStatus;
  duration?: number;
  details?: string;
}

export interface FileTimelineEvent {
  fileId: number;
  filename: string;
  timestamp: string;
  stage: string;
  status: 'started' | 'completed' | 'failed';
  details?: string;
}

export interface WorkerRuntimeStats {
  id: string;
  isRunning: boolean;
  concurrency: number;
  processed: number;
  failed: number;
}

const RECENT_FILES_KEY = 'fp:pipeline:recent';
const TIMELINE_KEY = 'fp:pipeline:timeline';
const LOGS_KEY = 'fp:logs';
const WORKER_STATS_KEY = 'fp:worker:stats';
const FILE_KEY_PREFIX = 'fp:pipeline:file:';

const MAX_RECENT_FILES = 20;
const MAX_TIMELINE = 500;
const MAX_LOGS = 500;
const FILE_TTL_SEC = 86_400;

interface StoredStage {
  status: StageStatus;
  start?: number;
  end?: number;
  details?: string;
}

const STAGE_ORDER: Array<{ key: string; label: string; icon: string }> = [
  { key: 'detect', label: 'Detect Type', icon: '🔍' },
  { key: 'parse', label: 'Parse File', icon: '📄' },
  { key: 'ocr', label: 'OCR (if needed)', icon: '👁️' },
  { key: 'extract', label: 'LLM Extract', icon: '🤖' },
  { key: 'normalize', label: 'Normalize', icon: '🔧' },
  { key: 'validate', label: 'Validate', icon: '✅' },
  { key: 'embed', label: 'Embed', icon: '🔢' },
  { key: 'fuzzy', label: 'Fuzzy Dedup', icon: '🔄' },
  { key: 'persist', label: 'Persist to DB', icon: '💾' },
];

export function appendLog(level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG', source: string, message: string): void {
  const line = `[${new Date().toISOString()}] ${level.padEnd(5)} [${source}] ${message}`;
  void redisConnection
    .multi()
    .lpush(LOGS_KEY, line)
    .ltrim(LOGS_KEY, 0, MAX_LOGS - 1)
    .exec()
    .catch(() => {});
}

export async function getRecentLogs(lines = 200): Promise<string[]> {
  const safeLimit = Math.min(MAX_LOGS, Math.max(1, Math.trunc(lines)));
  const items = await redisConnection.lrange(LOGS_KEY, 0, safeLimit - 1);
  return items.reverse();
}

export function trackPipelineStart(fileId: number, filename: string): void {
  const key = `${FILE_KEY_PREFIX}${fileId}`;
  void redisConnection
    .multi()
    .del(key)
    .hset(key, 'filename', filename, 'startedAt', String(Date.now()))
    .expire(key, FILE_TTL_SEC)
    .lpush(RECENT_FILES_KEY, String(fileId))
    .ltrim(RECENT_FILES_KEY, 0, MAX_RECENT_FILES - 1)
    .exec()
    .catch(() => {});
}

export function trackPipelineStage(
  fileId: number,
  stageKey: string,
  status: StageStatus,
  details?: string,
): void {
  const key = `${FILE_KEY_PREFIX}${fileId}`;
  const now = Date.now();

  void (async () => {
    const [filenameRaw, existingRaw] = await redisConnection.hmget(key, 'filename', stageKey);
    const filename = filenameRaw ?? `file-${fileId}`;
    let prev: StoredStage | undefined;
    if (existingRaw) {
      try {
        prev = JSON.parse(existingRaw) as StoredStage;
      } catch {
        prev = undefined;
      }
    }

    let next: StoredStage;
    let timelineStatus: FileTimelineEvent['status'];
    let timelineDetails = details;

    if (status === 'running') {
      next = { status, start: now, details };
      timelineStatus = 'started';
    } else if (status === 'done' || status === 'failed') {
      next = {
        status,
        start: prev?.start ?? now,
        end: now,
        details: details ?? prev?.details,
      };
      timelineStatus = status === 'done' ? 'completed' : 'failed';
    } else if (status === 'skipped') {
      next = { status, details };
      timelineStatus = 'completed';
      timelineDetails = details ? `${details} (skipped)` : 'skipped';
    } else {
      next = { status, details };
      timelineStatus = 'started';
    }

    const event: FileTimelineEvent = {
      fileId,
      filename,
      timestamp: new Date(now).toISOString().replace('T', ' ').slice(0, 19),
      stage: stageKey,
      status: timelineStatus,
      details: timelineDetails,
    };

    await redisConnection
      .multi()
      .hset(key, stageKey, JSON.stringify(next))
      .expire(key, FILE_TTL_SEC)
      .lpush(TIMELINE_KEY, JSON.stringify(event))
      .ltrim(TIMELINE_KEY, 0, MAX_TIMELINE - 1)
      .exec();
  })().catch(() => {});
}

export async function getFileStages(fileId: number): Promise<{
  found: boolean;
  filename?: string;
  startedAt?: number;
  stages: PipelineStage[];
}> {
  const data = await redisConnection.hgetall(`${FILE_KEY_PREFIX}${fileId}`);
  if (!data || Object.keys(data).length === 0) {
    return {
      found: false,
      stages: STAGE_ORDER.map((s) => ({ ...s, status: 'pending' as const })),
    };
  }

  const stages: PipelineStage[] = STAGE_ORDER.map((s) => {
    const raw = data[s.key];
    if (!raw) return { ...s, status: 'pending' as const };
    try {
      const parsed = JSON.parse(raw) as StoredStage;
      const duration =
        parsed.start !== undefined && parsed.end !== undefined
          ? Math.max(0, parsed.end - parsed.start)
          : undefined;
      return {
        ...s,
        status: parsed.status,
        duration,
        details: parsed.details,
      };
    } catch {
      return { ...s, status: 'pending' as const };
    }
  });

  return {
    found: true,
    filename: data.filename,
    startedAt: data.startedAt ? Number(data.startedAt) : undefined,
    stages,
  };
}

export async function getAggregatedStages(): Promise<PipelineStage[]> {
  const ids = await redisConnection.lrange(RECENT_FILES_KEY, 0, 9);
  if (ids.length === 0) {
    return STAGE_ORDER.map((s) => ({ ...s, status: 'pending' as const }));
  }

  const pipeline = redisConnection.pipeline();
  for (const id of ids) pipeline.hgetall(`${FILE_KEY_PREFIX}${id}`);
  const replies = (await pipeline.exec()) ?? [];

  const fileStages: Array<Record<string, StoredStage>> = [];
  for (const [err, data] of replies) {
    if (err || !data || typeof data !== 'object') continue;
    const parsed: Record<string, StoredStage> = {};
    for (const [k, v] of Object.entries(data as Record<string, string>)) {
      if (k === 'filename' || k === 'startedAt') continue;
      try {
        parsed[k] = JSON.parse(v) as StoredStage;
      } catch {
        // ignore malformed entry
      }
    }
    if (Object.keys(parsed).length > 0) fileStages.push(parsed);
  }

  if (fileStages.length === 0) {
    return STAGE_ORDER.map((s) => ({ ...s, status: 'pending' as const }));
  }

  return STAGE_ORDER.map((s) => {
    const entries = fileStages.map((f) => f[s.key]).filter(Boolean) as StoredStage[];
    if (entries.length === 0) return { ...s, status: 'pending' as const };

    const latest = entries[0];
    const duration =
      latest.start !== undefined && latest.end !== undefined
        ? Math.max(0, latest.end - latest.start)
        : undefined;

    let status: StageStatus = 'pending';
    if (entries.some((x) => x.status === 'failed')) status = 'failed';
    else if (entries.some((x) => x.status === 'running')) status = 'running';
    else if (entries.every((x) => x.status === 'done')) status = 'done';
    else if (entries.some((x) => x.status === 'done')) status = 'done';
    else if (entries.some((x) => x.status === 'skipped')) status = 'skipped';

    return {
      ...s,
      status,
      duration,
      details: latest.details,
    };
  });
}

export async function getPipelineTimeline(limit = 100): Promise<FileTimelineEvent[]> {
  const safeLimit = Math.min(MAX_TIMELINE, Math.max(1, Math.trunc(limit)));
  const raw = await redisConnection.lrange(TIMELINE_KEY, 0, safeLimit - 1);
  const events: FileTimelineEvent[] = [];
  for (const item of raw) {
    try {
      events.push(JSON.parse(item) as FileTimelineEvent);
    } catch {
      // ignore corrupted entry
    }
  }
  return events;
}

export function reportWorkerState(workerId: string, state: Omit<WorkerRuntimeStats, 'id'>): void {
  const payload = JSON.stringify({ ...state, id: workerId, updatedAt: Date.now() });
  void redisConnection.hset(WORKER_STATS_KEY, workerId, payload).catch(() => {});
}

export function removeWorkerState(workerId: string): void {
  void redisConnection.hdel(WORKER_STATS_KEY, workerId).catch(() => {});
}

export async function getWorkerStats(): Promise<WorkerRuntimeStats[]> {
  const raw = await redisConnection.hgetall(WORKER_STATS_KEY);
  const now = Date.now();
  const out: WorkerRuntimeStats[] = [];
  for (const [id, json] of Object.entries(raw)) {
    try {
      const parsed = JSON.parse(json) as WorkerRuntimeStats & { updatedAt?: number };
      const alive = parsed.updatedAt ? now - parsed.updatedAt < 60_000 : parsed.isRunning;
      out.push({
        id,
        isRunning: parsed.isRunning && alive,
        concurrency: parsed.concurrency,
        processed: parsed.processed,
        failed: parsed.failed,
      });
    } catch {
      // ignore invalid JSON
    }
  }
  return out;
}
