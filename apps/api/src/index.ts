import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { setEnvVar, maskKey } from "../../../services/settings/src/index";
import type {
  Actor,
  ApiError,
  AuditResponse,
  CreateTaskRequest,
  HealthResponse,
  SettingsResponse,
  StatusResponse,
  TaskEvent,
  TaskEventsResponse,
  TaskResponse,
  UpdateSettingsRequest,
  UpdateSettingsResponse
} from "../../../packages/contracts/src/api";
import type { TaskStatus } from "../../../packages/contracts/src/task";
import { PLAN_AGENTS } from "../../../agents/planner/src/index";
import { verifyIndependentQa } from "../../../agents/qa/src/index";
import {
InvalidTaskStateError,
KhanOrchestrator,
TaskNotFoundError
} from "../../../services/orchestrator/src/orchestrator";
import { AuditLog, DEFAULT_PAGE_LIMIT, FileAuditSink, MAX_PAGE_LIMIT, type AuditQuery } from "../../../services/audit/src/index";
import { ApiKeyAuth, bearerToken, roleAllows, type Principal } from "../../../services/auth/src/index";
import {
RateLimiter,
classify,
rateLimitsFromEnv,
type RateDecision,
type RateLimitConfig
} from "../../../services/rate-limit/src/index";
import { collectStatus } from "../../../services/status/src/index";
import { ModelClient, modelConfigFromEnv, type ModelConfig, type ModelHealth } from "../../../services/model-router/src/client";
import { createModelCodingHandler } from "../../../agents/coding/src/model-handler";
import { createWorkspaceCodingHandler } from "../../../agents/coding/src/workspace-handler";
import { WorkspaceManager } from "../../../services/workspace/src/index";
import { TaskStore } from "../../../services/orchestrator/src/task-store";
import { FileTaskPersistence } from "../../../services/orchestrator/src/task-persistence";
import { parseVoiceIntent, type VoiceResponse } from "./voice";
import { GhostRegistry, MIN_INTERVAL_MS, nextCronFire, parseCron, type Ghost, type GhostReport } from "../../../packages/core/src/ghost";
import { MindCloneRegistry, MINDCLONE_MAX_NAME_LENGTH, MINDCLONE_MAX_SOURCE_BYTES, MINDCLONE_MAX_SOURCES, type MindClone, type MindCloneReport } from "../../../packages/core/src/mindclone";
import { SwarmArena, SWARM_DEFAULT_SIZE, SWARM_MAX_SIZE, SWARM_MIN_SIZE, type Swarm, type SwarmReport } from "../../../packages/core/src/swarm";

const PORT = Number(process.env.API_PORT ?? 3001);

/**
 * A mutable holder for the live ModelClient so the Settings endpoint can hot-swap
 * the model without restarting the process.
 */
export class ModelHolder {
  constructor(public client: ModelClient | undefined) {}

  health(): ModelHealth {
    return this.client!.health();
  }
}
const MAX_BODY_BYTES = 1024 * 1024;
const TASK_ROUTE = /^\/v1\/tasks\/([^/]+)(?:\/(approve|reject|cancel|events))?$/;
const EVENTS_PATH = /^\/v1\/tasks\/[^/]+\/events$/;
const VOICE_PATH = /^\/v1\/voice$/;
const GHOST_PATH = /^\/v1\/ghost$/;
const GHOST_ID_PATH = /^\/v1\/ghost\/([^/]+)$/;
const SWARM_PATH = /^\/v1\/swarm$/;
const SWARM_ID_PATH = /^\/v1\/swarm\/([^/]+)$/;
const MINDCLONE_PATH = /^\/v1\/mindclone$/;
const MINDCLONE_ID_PATH = /^\/v1\/mindclone\/([^/]+)$/;
const DEFAULT_CORS_ORIGINS = ["http://127.0.0.1:5173", "http://localhost:5173"];
const DEFAULT_HEARTBEAT_MS = 15_000;
const SSE_RETRY_MS = 2_000;
const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(["completed", "failed", "cancelled"]);

export interface KhanApiServerOptions {
  /** Browser origins allowed to call the API. Defaults to API_CORS_ORIGINS or the Vite dev server. */
  corsOrigins?: string[];
  /** Interval between keep-alive comments on event streams. */
  heartbeatMs?: number;
  /** How long a browser waits before reconnecting a dropped event stream. */
  retryMs?: number;
  /**
   * Clock in ms, used for uptime and the rate limiter. Injectable so tests need no real waiting.
   */
  clock?: () => number;
  /** Requests per minute per client. Defaults to the KHAN_RATE_LIMIT_* environment variables; 0 turns a limit off. */
  rateLimits?: RateLimitConfig;
  /** API keys. Defaults to KHAN_API_KEYS; with none configured every request is accepted as "anonymous". */
  auth?: ApiKeyAuth;
  /**
   * Who a request comes from, for rate limiting. Defaults to the socket's address. Override it only to trust a
   * reverse proxy's forwarded address (or in tests): anything else lets a caller pick its own bucket.
   */
  clientAddress?: (req: IncomingMessage) => string;
  /** The model client, when a key is configured. Only used to report the Model Router's status. */
  model?: { health(): ModelHealth };
  /** Mutable model holder for hot-reload via /v1/settings. When provided, takes precedence over `model`. */
  modelHolder?: ModelHolder;
  /** Absolute path to the root .env file. Required for /v1/settings POST to persist key changes. */
  envPath?: string;
/**
* The ghost registry, which persists to <dir>/ghosts.jsonl. Defaults to the KHAN_GHOST_DIR directory, else
* "data". Inject one to keep a server's ghosts out of that shared file: two registries on one directory
* load each other's ghosts, which is what persistence across a restart is for and is wrong between tests.
*/
ghosts?: GhostRegistry;
/** The swarm arena. In memory only: a restart forgets finished swarms. Inject one to keep a test server's swarms its own. */
swarms?: SwarmArena;
/**
 * The Mind Clone registry, which persists to <dir>/mindclones.jsonl.
 * Defaults to KHAN_GHOST_DIR (same dir as ghosts) or "data".
 */
mindclones?: MindCloneRegistry;
}

const SERVICE_NAME = "khan-os-api";

function readVersion(): string {
try {
const raw = readFileSync(join(__dirname, "../../../package.json"), "utf8");
return (JSON.parse(raw) as { version?: string }).version ?? "unknown";
} catch {
return "unknown";
}
}

function corsOriginsFromEnv(): string[] {
const configured = process.env.API_CORS_ORIGINS?.split(",").map((origin) => origin.trim()).filter(Boolean);
return configured?.length ? configured : DEFAULT_CORS_ORIGINS;
}

function corsHeaders(origin: string | undefined, allowed: ReadonlySet<string>): Record<string, string> {
if (!origin || !allowed.has(origin)) return {};
return {
"Access-Control-Allow-Origin": origin,
// Without this a browser page cannot read the rate limit headers.
"Access-Control-Expose-Headers": "X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After",
Vary: "Origin"
};
}

/** The caller's address. Only the socket is trusted: X-Forwarded-For can be set by anyone. */
function clientIp(req: IncomingMessage): string {
const raw = req.socket.remoteAddress ?? "unknown";
return raw.startsWith("::ffff:") ? raw.slice("::ffff:".length) : raw;
}

/** X-RateLimit-Reset is when the bucket will be full again, in whole Unix seconds. Retry-After is in seconds too. */
function rateHeaders(decision: RateDecision): Record<string, string> {
return {
"X-RateLimit-Limit": String(decision.limit),
"X-RateLimit-Remaining": String(decision.remaining),
"X-RateLimit-Reset": String(Math.ceil(decision.resetAtMs / 1000)),
...(decision.limited ? { "Retry-After": String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))) } : {})
};
}

class HttpError extends Error {
constructor(
readonly status: number,
readonly code: string,
readonly detail?: string,
readonly headers: Record<string, string> = {}
) {
super(detail ?? code);
}
}

interface EventStreamRequest {
kind: "event-stream";
taskId: string;
/** Only events with a higher sequence number are sent (from the Last-Event-ID header). */
afterSeq: number;
}

type RouteResult =
  | [status: number, payload: HealthResponse | StatusResponse | AuditResponse | TaskResponse | TaskEventsResponse | SettingsResponse | UpdateSettingsResponse | VoiceResponse | GhostReport | { ghosts: Ghost[] } | SwarmReport | { swarms: Swarm[] } | MindCloneReport | { clones: MindClone[] }]
  | EventStreamRequest;

const AUDIT_ORDERS = ["asc", "desc"] as const;

function badQuery(code: string, detail: string): HttpError {
return new HttpError(400, code, detail);
}

function textParam(params: URLSearchParams, name: string): string | undefined {
const value = params.get(name);
if (value === null) return undefined;
if (!value.trim()) throw badQuery(`invalid_${name}`, `${name} must not be empty`);
return value;
}

function timeParam(params: URLSearchParams, name: "since" | "until"): string | undefined {
const value = textParam(params, name);
if (value !== undefined && Number.isNaN(Date.parse(value))) throw badQuery(`invalid_${name}`, `${name} must be an ISO 8601 timestamp`);
return value;
}

function auditQueryFrom(params: URLSearchParams): { query: AuditQuery; order: "asc" | "desc"; limit: number } {
const order = (params.get("order") ?? "desc") as (typeof AUDIT_ORDERS)[number];
if (!AUDIT_ORDERS.includes(order)) throw badQuery("invalid_order", "order must be asc or desc");

const rawLimit = params.get("limit");
const limit = rawLimit === null ? DEFAULT_PAGE_LIMIT : Number(rawLimit);
if (!/^\d+$/.test(rawLimit ?? "1") || limit < 1 || limit > MAX_PAGE_LIMIT) {
throw badQuery("invalid_limit", `limit must be a whole number from 1 to ${MAX_PAGE_LIMIT}`);
}

const rawCursor = params.get("cursor");
if (rawCursor !== null && (!/^\d+$/.test(rawCursor) || Number(rawCursor) < 1)) {
throw badQuery("invalid_cursor", "cursor must be the nextCursor value from a previous page");
}

return {
order,
limit,
query: {
taskId: textParam(params, "taskId"),
type: textParam(params, "type"),
actor: textParam(params, "actor"),
since: timeParam(params, "since"),
until: timeParam(params, "until"),
order,
limit,
cursor: rawCursor === null ? null : Number(rawCursor)
}
};
}

function readAudit(orchestrator: KhanOrchestrator, params: URLSearchParams): AuditResponse {
const { query, order, limit } = auditQueryFrom(params);
const { entries, nextCursor, total } = orchestrator.auditLog.query(query);
return { entries, page: { order, limit, nextCursor: nextCursor === null ? null : String(nextCursor) }, total };
}

/** Records an attempt that was refused because of the task's state (approving a task that isn't waiting, and so on). */
function refusalAudited<T>(orchestrator: KhanOrchestrator, action: string, taskId: string, actor: Actor, attempt: () => T): T {
try {
return attempt();
} catch (error) {
if (error instanceof InvalidTaskStateError) {
orchestrator.auditLog.record({
at: new Date().toISOString(),
taskId,
type: "request.refused",
actor,
data: { action, taskStatus: error.status, reason: error.message }
});
}
throw error;
}
}

function send(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) {
const body = JSON.stringify(payload);
res.writeHead(status, {
...headers,
"Content-Type": "application/json; charset=utf-8",
"Content-Length": Buffer.byteLength(body)
});
res.end(body);
}

function methodNotAllowed(allowed: string[]): HttpError {
return new HttpError(405, "method_not_allowed", `Allowed: ${allowed.join(", ")}`, { Allow: allowed.join(", ") });
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
return new Promise((resolve, reject) => {
const chunks: Buffer[] = [];
let size = 0;
req.on("data", (chunk: Buffer) => {
size += chunk.length;
if (size <= MAX_BODY_BYTES) chunks.push(chunk);
});
req.on("end", () => {
if (size > MAX_BODY_BYTES) return reject(new HttpError(413, "payload_too_large", `Max ${MAX_BODY_BYTES} bytes`));
const text = Buffer.concat(chunks).toString("utf8");
if (!text.trim()) return resolve({});
try {
resolve(JSON.parse(text));
} catch {
reject(new HttpError(400, "invalid_json"));
}
});
req.on("error", reject);
});
}

function asObject(body: unknown): Record<string, unknown> {
if (typeof body !== "object" || body === null || Array.isArray(body)) {
throw new HttpError(400, "invalid_body", "Request body must be a JSON object");
}
return body as Record<string, unknown>;
}

function parseCreateTask(body: unknown): CreateTaskRequest {
const { goal, projectId } = asObject(body);
if (typeof goal !== "string" || !goal.trim()) throw new HttpError(400, "goal_required");
if (projectId !== undefined && (typeof projectId !== "string" || !projectId.trim())) {
throw new HttpError(400, "invalid_project_id", "projectId must be a non-empty string");
}
return { goal: goal.trim(), projectId: projectId?.trim() };
}

function parseReason(body: unknown): string | undefined {
const { reason } = asObject(body);
if (reason === undefined) return undefined;
if (typeof reason !== "string") throw new HttpError(400, "invalid_reason", "reason must be a string");
return reason.trim() || undefined;
}

function decodeTaskId(raw: string): string {
try {
return decodeURIComponent(raw);
} catch {
throw new HttpError(400, "invalid_task_id");
}
}

function wantsEventStream(req: IncomingMessage): boolean {
return (req.headers.accept ?? "").includes("text/event-stream");
}

function lastEventId(req: IncomingMessage): number {
const raw = req.headers["last-event-id"];
const seq = Number(Array.isArray(raw) ? raw[0] : raw);
return Number.isInteger(seq) && seq > 0 ? seq : 0;
}

/**
* The last event a task emits. Completion and failure end with their own event, which follows the status change,
* so the stream must not close on the status change itself. A cancel emits its own event first, so it ends on the
* status change.
*/
function isTerminalEvent(event: TaskEvent): boolean {
if (event.type === "task.completed" || event.type === "task.failed") return true;
return event.type === "task.status_changed" && event.data.to === "cancelled";
}

/**
* Streams a task's events as Server-Sent Events: replays events after `afterSeq`, then sends
* new ones live. Each event's `id` is its sequence number, so a reconnecting EventSource resumes
* via Last-Event-ID. Once the task reaches a terminal status the server sends `event: end` and
* closes, which tells the client to stop reconnecting.
*/
function streamTaskEvents(
orchestrator: KhanOrchestrator,
res: ServerResponse,
{ taskId, afterSeq }: EventStreamRequest,
cors: Record<string, string>,
heartbeatMs: number,
retryMs: number
): void {
res.writeHead(200, {
...cors,
"Content-Type": "text/event-stream; charset=utf-8",
"Cache-Control": "no-cache, no-transform",
Connection: "keep-alive",
"X-Accel-Buffering": "no"
});
res.write(`retry: ${retryMs}\n\n`);

let lastSentSeq = afterSeq;
let closed = false;
let unsubscribe = () => {};
let heartbeat: NodeJS.Timeout | undefined;

const close = () => {
if (closed) return;
closed = true;
unsubscribe();
clearInterval(heartbeat);
res.end();
};
const end = () => {
if (closed) return;
res.write("event: end\ndata: {}\n\n");
close();
};
const sendEvent = (event: TaskEvent) => {
if (closed || event.seq <= lastSentSeq) return;
lastSentSeq = event.seq;
res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
if (isTerminalEvent(event)) end();
};

// Subscribe before replaying so no event can fall between the history and the live feed;
// the sequence check drops anything already sent.
unsubscribe = orchestrator.subscribe(taskId, sendEvent);
heartbeat = setInterval(() => res.write(": keep-alive\n\n"), heartbeatMs);
res.on("close", close);

for (const event of orchestrator.events(taskId)) sendEvent(event);
if (TERMINAL_STATUSES.has(orchestrator.get(taskId).task.status)) end();
}

async function route(
  orchestrator: KhanOrchestrator,
  req: IncomingMessage,
  status: () => StatusResponse,
  actor: Actor,
  ghosts: GhostRegistry,
  swarms: SwarmArena,
  mindclones: MindCloneRegistry,
  modelHolder?: ModelHolder,
  envPath?: string
): Promise<RouteResult> {
const method = req.method ?? "GET";
const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");

  if (pathname === "/v1/settings") {
    if (method === "GET") {
      const currentKey = process.env.NVIDIA_API_KEY?.trim();
      const currentModel = process.env.KHAN_MODEL?.trim() ?? "google/gemma-4-31b-it";
      const configured = modelHolder ? !!modelHolder.client : false;
      return [200, { modelRouter: { configured, model: currentModel, keyMasked: currentKey ? maskKey(currentKey) : null } } satisfies SettingsResponse];
    }
    if (method === "POST") {
      const body = asObject(await readJsonBody(req));
      const { nvidiaApiKey } = body as UpdateSettingsRequest;
      if (typeof nvidiaApiKey === "string" && envPath) {
        setEnvVar(envPath, "NVIDIA_API_KEY", nvidiaApiKey || null);
        if (nvidiaApiKey) process.env.NVIDIA_API_KEY = nvidiaApiKey;
        else delete process.env.NVIDIA_API_KEY;
        if (modelHolder) {
          const newConfig = modelConfigFromEnv();
          modelHolder.client = newConfig ? new ModelClient(newConfig) : undefined;
          if (modelHolder.client) {
            const probe = modelHolder.client;
            probe.chat([{ role: "user", content: "Reply with the single word: ready" }], { maxTokens: 256 }).then(
              () => console.log("Model: startup check passed after settings update."),
              (e: unknown) => console.error(`Model: startup check failed after settings update: ${e instanceof Error ? e.message : String(e)}`)
            );
          }
        }
      }
      const configured = modelHolder ? !!modelHolder.client : false;
      return [200, { ok: true, configured } satisfies UpdateSettingsResponse];
    }
    throw methodNotAllowed(["GET", "POST"]);
  }

if (pathname === "/v1/audit") {
if (method !== "GET") throw methodNotAllowed(["GET"]);
return [200, readAudit(orchestrator, searchParams)];
}

if (pathname === "/health") {
if (method !== "GET") throw methodNotAllowed(["GET"]);
return [200, { status: "ok", service: SERVICE_NAME }];
}

if (pathname === "/v1/status") {
if (method !== "GET") throw methodNotAllowed(["GET"]);
return [200, status()]; // always 200: a failing component shows as "degraded" in the body
}

if (pathname === "/v1/tasks") {
if (method !== "POST") throw methodNotAllowed(["POST"]);
const { goal, projectId } = parseCreateTask(await readJsonBody(req));
return [201, orchestrator.start(goal, projectId, actor)];
}

// ── Phase 6: JARVIS voice relay ────────────────────────────────────────────
if (VOICE_PATH.test(pathname)) {
if (method !== "POST") throw methodNotAllowed(["POST"]);
const obj = asObject(await readJsonBody(req));
const rawUtterance = obj.utterance;
if (typeof rawUtterance !== "string" || !rawUtterance.trim()) {
throw new HttpError(400, "utterance_required", "utterance must be a non-empty string");
}
const utterance = rawUtterance.trim();
const taskId = typeof obj.taskId === "string" ? obj.taskId.trim() || undefined : undefined;
const intent = parseVoiceIntent(utterance);

const response: VoiceResponse = { intent: intent.kind, message: "" };

switch (intent.kind) {
case "new_task": {
const report = orchestrator.start(intent.goal, "jarvis", actor);
response.taskId = report.task.id;
response.goal = intent.goal;
response.message = `Task created: ${intent.goal}`;
return [201, response];
}
case "approve": {
if (!taskId) throw new HttpError(400, "task_id_required", "taskId is required for approve");
const report = refusalAudited(orchestrator, "approve", taskId, actor, () =>
orchestrator.approve(taskId, undefined, actor)
);
response.taskId = report.task.id;
response.message = `Approved task ${taskId}`;
return [202, response];
}
case "reject": {
if (!taskId) throw new HttpError(400, "task_id_required", "taskId is required for reject");
const report = refusalAudited(orchestrator, "reject", taskId, actor, () =>
orchestrator.reject(taskId, undefined, actor)
);
response.taskId = report.task.id;
response.message = `Rejected task ${taskId}`;
return [200, response];
}
case "cancel": {
if (!taskId) throw new HttpError(400, "task_id_required", "taskId is required for cancel");
const report = refusalAudited(orchestrator, "cancel", taskId, actor, () =>
orchestrator.cancel(taskId, undefined, actor)
);
response.taskId = report.task.id;
response.message = `Cancelled task ${taskId}`;
return [200, response];
}
case "status": {
if (!taskId) throw new HttpError(400, "task_id_required", "taskId is required for status");
const report = orchestrator.get(taskId);
response.taskId = report.task.id;
response.message = `Task ${taskId} is ${report.task.status}`;
return [200, response];
}
case "unknown":
default:
throw new HttpError(422, "unrecognized_utterance", `Could not understand: "${utterance}"`);
}
}
// ── End Phase 6 ──────────────────────────────────────────────

  // ── Phase 7a: Ghost Mode ───────────────────────────────────────────────────
  if (GHOST_PATH.test(pathname)) {
    if (method === "GET") return [200, { ghosts: ghosts.list() }];
    if (method !== "POST") throw methodNotAllowed(["GET", "POST"]);

    const body = asObject(await readJsonBody(req));
    const goal = body.goal;
    if (typeof goal !== "string" || !goal.trim()) {
      throw new HttpError(400, "goal_required", "goal must be a non-empty string");
    }
    const schedule = body.schedule;
    if (schedule === undefined || schedule === null) {
      throw new HttpError(400, "schedule_required", "schedule is required");
    }
    if (typeof schedule !== "object" || schedule === null) {
      throw new HttpError(400, "invalid_schedule", 'schedule must be an object with type "interval" or "cron"');
    }
    const scheduleType = (schedule as Record<string, unknown>).type;
    if (scheduleType === "interval") {
      // Checked here as well as in the registry, so the caller gets a 400 rather than a 500.
      const ms = Number((schedule as Record<string, unknown>).ms);
      if (!Number.isFinite(ms) || ms < MIN_INTERVAL_MS) {
        throw new HttpError(400, "interval_too_short", `schedule.ms must be at least ${MIN_INTERVAL_MS}`);
      }
      return [201, ghosts.register(goal.trim(), { type: "interval", ms }, actor)];
    }
    if (scheduleType === "cron") {
      const expression = (schedule as Record<string, unknown>).expression;
      if (typeof expression !== "string" || !expression.trim()) {
        throw new HttpError(400, "cron_expression_required", "schedule.expression must be a non-empty cron string");
      }
      try {
        parseCron(expression.trim());
      } catch (err) {
        throw new HttpError(400, "cron_invalid", (err as Error).message);
      }
      const tz = (schedule as Record<string, unknown>).tz;
      const tzStr = typeof tz === "string" ? tz.trim() || undefined : undefined;
      const next = nextCronFire(expression.trim(), new Date(), tzStr);
      if (!next) {
        throw new HttpError(400, "cron_no_future_fire", "expression never fires within 4 years");
      }
      return [201, ghosts.register(goal.trim(), { type: "cron", expression: expression.trim(), ...(tzStr ? { tz: tzStr } : {}) }, actor)];
    }
    throw new HttpError(400, "invalid_schedule", 'schedule.type must be "interval" or "cron"');
  }

  const ghostMatch = GHOST_ID_PATH.exec(pathname);
  if (ghostMatch) {
    let ghostId: string;
    try {
      ghostId = decodeURIComponent(ghostMatch[1]);
    } catch {
      throw new HttpError(400, "invalid_ghost_id");
    }
    try {
      if (method === "GET") return [200, ghosts.get(ghostId)];
      if (method === "DELETE") return [200, ghosts.remove(ghostId)];
      if (method === "PATCH") {
        const { action } = asObject(await readJsonBody(req));
        if (action !== "pause" && action !== "resume") {
          throw new HttpError(400, "invalid_action", 'action must be "pause" or "resume"');
        }
        return [200, action === "pause" ? ghosts.pause(ghostId) : ghosts.resume(ghostId)];
      }
      throw methodNotAllowed(["GET", "PATCH", "DELETE"]);
    } catch (error) {
      // The registry signals these by message; map them onto the API's error codes.
      if (error instanceof HttpError) throw error;
      if (error instanceof Error && error.message === "ghost_not_found") throw new HttpError(404, "ghost_not_found");
      if (error instanceof Error && error.message === "ghost_deleted") throw new HttpError(409, "ghost_deleted");
      throw error;
    }
  }
  // ── End Phase 7a ───────────────────────────────────────────────────────────

  // ── Phase 7c: Swarm Wars ───────────────────────────────────────────────────
  if (SWARM_PATH.test(pathname)) {
    if (method === "GET") return [200, { swarms: swarms.list() }];
    if (method !== "POST") throw methodNotAllowed(["GET", "POST"]);

    const body = asObject(await readJsonBody(req));
    const problem = body.problem;
    if (typeof problem !== "string" || !problem.trim()) {
      throw new HttpError(400, "problem_required", "problem must be a non-empty string");
    }
    const size = body.size === undefined ? SWARM_DEFAULT_SIZE : Number(body.size);
    try {
      return [202, swarms.launch(problem, actor, size)];
    } catch (error) {
      if (error instanceof Error && error.message === "invalid_size") {
        throw new HttpError(400, "invalid_size", `size must be a whole number from ${SWARM_MIN_SIZE} to ${SWARM_MAX_SIZE}`);
      }
      throw error;
    }
  }

  const swarmMatch = SWARM_ID_PATH.exec(pathname);
  if (swarmMatch) {
    if (method !== "GET") throw methodNotAllowed(["GET"]);
    let swarmId: string;
    try {
      swarmId = decodeURIComponent(swarmMatch[1]);
    } catch {
      throw new HttpError(400, "invalid_swarm_id");
    }
    try {
      return [200, swarms.get(swarmId)];
    } catch (error) {
      if (error instanceof Error && error.message === "swarm_not_found") throw new HttpError(404, "swarm_not_found");
      throw error;
    }
  }
  // ── End Phase 7c ───────────────────────────────────────────────────────────

  // ── Phase 7d — Mind Clone ─────────────────────────────────────────────────
  if (MINDCLONE_PATH.test(pathname)) {
    if (method === "GET") return [200, { clones: mindclones.list(actor) }];
    if (method !== "POST") throw methodNotAllowed(["GET", "POST"]);
    const body = asObject(await readJsonBody(req));

    const name = body.name;
    if (typeof name !== "string" || !name.trim()) {
      throw new HttpError(400, "name_required", "name must be a non-empty string");
    }
    if (name.length > MINDCLONE_MAX_NAME_LENGTH) {
      throw new HttpError(400, "name_too_long", `name must be at most ${MINDCLONE_MAX_NAME_LENGTH} chars`);
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(name.trim())) {
      throw new HttpError(400, "name_invalid", "name may only contain alphanumeric characters, dashes and underscores");
    }

    const rawSources = body.sources;
    if (!Array.isArray(rawSources) || rawSources.length === 0) {
      throw new HttpError(400, "sources_required", "sources must be a non-empty array");
    }
    if (rawSources.length > MINDCLONE_MAX_SOURCES) {
      throw new HttpError(400, "sources_limit", `max ${MINDCLONE_MAX_SOURCES} sources per training run`);
    }
    const sources: { label: string; content: string }[] = [];
    for (let i = 0; i < rawSources.length; i++) {
      const s = rawSources[i] as Record<string, unknown>;
      if (typeof s?.label !== "string" || typeof s?.content !== "string") {
        throw new HttpError(400, "source_invalid", `sources[${i}] must have string fields "label" and "content"`);
      }
      if (Buffer.byteLength(s.content, "utf-8") > MINDCLONE_MAX_SOURCE_BYTES) {
        throw new HttpError(400, "source_too_large", `sources[${i}] exceeds ${MINDCLONE_MAX_SOURCE_BYTES} bytes`);
      }
      sources.push({ label: s.label, content: s.content });
    }
    try {
      return [201, mindclones.train(name.trim(), sources, actor)];
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("clone_name_taken")) throw new HttpError(409, "clone_name_taken", error.message);
      throw error;
    }
  }

  const mindcloneMatch = MINDCLONE_ID_PATH.exec(pathname);
  if (mindcloneMatch) {
    let cloneId: string;
    try {
      cloneId = decodeURIComponent(mindcloneMatch[1]);
    } catch {
      throw new HttpError(400, "invalid_clone_id");
    }
    try {
      if (method === "GET") return [200, mindclones.get(cloneId)];
      if (method === "DELETE") return [200, mindclones.archive(cloneId)];
      throw methodNotAllowed(["GET", "DELETE"]);
    } catch (error) {
      if (error instanceof Error && error.message === "clone_not_found") throw new HttpError(404, "clone_not_found");
      throw error;
    }
  }
  // ── End Phase 7d ───────────────────────────────────────────────────────────

const match = TASK_ROUTE.exec(pathname);
if (!match) throw new HttpError(404, "not_found");
const taskId = decodeTaskId(match[1]);
const action = match[2];

if (action === undefined || action === "events") {
if (method !== "GET") throw methodNotAllowed(["GET"]);
if (action === undefined) return [200, orchestrator.get(taskId)];

if (!wantsEventStream(req)) return [200, { taskId, events: orchestrator.events(taskId) }];
orchestrator.get(taskId); // Unknown tasks get a JSON 404 before any stream headers are sent.
return { kind: "event-stream", taskId, afterSeq: lastEventId(req) };
}

if (method !== "POST") throw methodNotAllowed(["POST"]);
const body = await readJsonBody(req);
switch (action) {
case "approve": {
const reason = parseReason(body);
return [202, refusalAudited(orchestrator, "approve", taskId, actor, () => orchestrator.approve(taskId, reason, actor))];
}
case "reject": {
const reason = parseReason(body);
return [200, refusalAudited(orchestrator, "reject", taskId, actor, () => orchestrator.reject(taskId, reason, actor))];
}
case "cancel": {
const reason = parseReason(body);
return [200, refusalAudited(orchestrator, "cancel", taskId, actor, () => orchestrator.cancel(taskId, reason, actor))];
}
default:
throw new HttpError(404, "not_found");
}
}

function toError(error: unknown): { status: number; body: ApiError; headers?: Record<string, string> } {
if (error instanceof HttpError) {
return { status: error.status, body: { error: error.code, detail: error.detail }, headers: error.headers };
}
if (error instanceof TaskNotFoundError) {
return { status: 404, body: { error: "task_not_found", detail: error.message } };
}
if (error instanceof InvalidTaskStateError) {
return { status: 409, body: { error: "invalid_task_state", detail: error.message } };
}
return {
status: 500,
body: { error: "internal_error", detail: error instanceof Error ? error.message : String(error) }
};
}

export function createKhanApiServer(
  orchestrator = new KhanOrchestrator(),
  {
    corsOrigins = corsOriginsFromEnv(),
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    retryMs = SSE_RETRY_MS,
    clock = Date.now,
    rateLimits = rateLimitsFromEnv(),
    auth = ApiKeyAuth.fromEnv(),
    clientAddress = clientIp,
    model,
    modelHolder,
    envPath,
    ghosts = new GhostRegistry(orchestrator, process.env.KHAN_GHOST_DIR ?? "data"),
    swarms = new SwarmArena(orchestrator),
    mindclones = new MindCloneRegistry(process.env.KHAN_GHOST_DIR ?? "data")
  }: KhanApiServerOptions = {}
) {
  const allowedOrigins = new Set(corsOrigins);
  const version = readVersion();
  const startedAt = clock();
  const limiter = new RateLimiter(rateLimits, clock);
  // When a ModelHolder is provided it takes precedence over the static model option.
  const modelForStatus = modelHolder ?? model;
  const status = () =>
    collectStatus({
      service: SERVICE_NAME,
      version,
      startedAt,
      now: clock,
      diagnostics: () => orchestrator.diagnostics(),
      planAgents: PLAN_AGENTS,
      verify: verifyIndependentQa,
      rateLimiter: limiter,
      model: modelForStatus
    });

  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const cors = corsHeaders(req.headers.origin, allowedOrigins);
    if (req.method === "OPTIONS") {
      // A preflight carries no credentials and takes no token.
      const preflight = Object.keys(cors).length
        ? {
            ...cors,
            "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            "Access-Control-Max-Age": "600"
          }
        : {};
      res.writeHead(204, preflight);
      res.end();
      return;
    }
let url: URL;
try {
url = new URL(req.url ?? "/", "http://localhost");
} catch {
send(res, 400, { error: "invalid_url" }, cors);
return;
}

// Every response, errors included, carries the limit headers of the bucket it was counted against.
const headers: Record<string, string> = { ...cors };
const rateClass = classify(req.method ?? "GET", url.pathname);
let decision = limiter.check(rateClass, `ip:${clientAddress(req)}`);
const refuse = (limited: RateDecision) => {
send(res, 429, { error: "rate_limited", retryAfterMs: limited.retryAfterMs }, { ...headers, ...rateHeaders(limited) });
};
// 1. The per-client limit comes first, so requests that will be refused anyway (unknown paths, bad input, wrong keys)
// still cost a token: guessing keys is rate limited too.
if (decision?.limited) return refuse(decision);

// 2. Authentication. /health and /v1/status are open by design.
let actor: Actor = "anonymous";
let principal: Principal | null = null;
if (auth.enabled && url.pathname !== "/health" && url.pathname !== "/v1/status") {
// A browser's EventSource cannot set headers, so the event stream (and only it) also accepts ?token=.
const fromQuery = EVENTS_PATH.test(url.pathname) ? (url.searchParams.get("token") ?? undefined) : undefined;
principal = auth.authenticate(bearerToken(req.headers.authorization) ?? fromQuery);
if (!principal) {
if (decision) Object.assign(headers, rateHeaders(decision));
send(res, 401, { error: "unauthorized" }, { ...headers, "WWW-Authenticate": 'Bearer realm="khan-os"' });
return;
}
actor = principal.name;

      // Authorization is separate from authentication: a valid key may still lack permission for this action.
      if (!roleAllows(principal.role, req.method ?? "GET", url.pathname)) {
        send(res, 403, { error: "forbidden", detail: "This API key role cannot perform this action." }, headers);
        return;
      }

      // 3. The key's own limit, on top of the client's: one key shared across many addresses is still one caller.
      const byKey = limiter.check(rateClass, `key:${principal.name}`);
      if (byKey?.limited) return refuse(byKey);
      if (byKey && (!decision || byKey.remaining < decision.remaining)) decision = byKey;
    }
    if (decision) Object.assign(headers, rateHeaders(decision));

    route(orchestrator, req, status, actor, ghosts, swarms, mindclones, modelHolder, envPath).then(
      (result) => {
        if ("kind" in result) streamTaskEvents(orchestrator, res, result, headers, heartbeatMs, retryMs);
        else send(res, result[0], result[1], headers);
      },
      (error: unknown) => {
        const { status, body, headers: errorHeaders } = toError(error);
        send(res, status, body, { ...headers, ...errorHeaders });
      }
    );
  });
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("apps/api/src/index.ts")) {
  // Run as a server, the audit log is kept in a file (git-ignored data/ folder unless KHAN_AUDIT_FILE says otherwise).
  // Secrets such as NVIDIA_API_KEY live in a git-ignored .env file, if there is one. Variables already set win.
  if (existsSync(join(process.cwd(), ".env"))) process.loadEnvFile(join(process.cwd(), ".env"));
  const auditFile = process.env.KHAN_AUDIT_FILE ?? join(process.cwd(), "data", "audit.jsonl");
  const audit = new AuditLog(new FileAuditSink(auditFile));

  let auth: ApiKeyAuth;
  let modelConfig: ModelConfig | null;
  try {
    auth = ApiKeyAuth.fromEnv();
    modelConfig = modelConfigFromEnv();
  } catch (error) {
    // A half-configured auth or model must stop the server, not silently run without it.
    console.error(`Cannot start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const modelClient = modelConfig ? new ModelClient(modelConfig) : undefined;
  const modelHolder = new ModelHolder(modelClient);
  const envFilePath = join(process.cwd(), ".env");
  const tasksFile = process.env.KHAN_TASKS_FILE ?? join(process.cwd(), "data", "tasks.json");
  let store: TaskStore;
  try {
    store = new TaskStore(new FileTaskPersistence(tasksFile));
  } catch (error) {
    console.error(`Cannot start: could not read the task file ${tasksFile}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  // With a model the coding agent works in a sandbox copy of this project (set KHAN_WORKSPACE=off for text-only analysis).
  const useWorkspace = modelClient && process.env.KHAN_WORKSPACE?.trim().toLowerCase() !== "off";
  const workspaces = new WorkspaceManager({
    source: process.cwd(),
    base: process.env.KHAN_WORKSPACE_DIR ?? join(process.cwd(), "data", "workspaces")
  });
  const orchestrator = new KhanOrchestrator(
    undefined,
    undefined,
    modelClient ? (useWorkspace ? createWorkspaceCodingHandler(modelClient, workspaces) : createModelCodingHandler(modelClient)) : undefined,
    store,
    audit
  );
  if (modelClient) {
    // One real, tiny call at startup, so the Model Router's status reflects a real answer rather than a guess.
    // Room for a reasoning model to think before it answers: with 8 tokens it returns an empty message and the check fails.
    modelClient.chat([{ role: "user", content: "Reply with the single word: ready" }], { maxTokens: 256 }).then(
      () => console.log(`Model: ${modelClient.model} answered the startup check.`),
      (error: unknown) => console.error(`Model: startup check failed: ${error instanceof Error ? error.message : String(error)}`)
    );
  }
  createKhanApiServer(orchestrator, { auth, modelHolder, envPath: envFilePath }).listen(PORT, "127.0.0.1", () => {
    console.log(
      !modelClient
        ? "Model: none (NVIDIA_API_KEY is not set): agent steps are stubs."
        : useWorkspace
          ? `Model: ${modelClient.model}. The coding agent works in sandbox copies under ${workspaces.base}; the real project is never changed.`
          : `Model: ${modelClient.model} (text-only: the coding agent proposes but changes no files)`
    );
    const health = audit.health();
    console.log(`KHAN OS API: http://127.0.0.1:${PORT}`);
    console.log(`Tasks: ${tasksFile} (${store.all().length} loaded)`);
    console.log(
      auth.enabled
        ? `Auth: on (${auth.names().join(", ")}). Requests need "Authorization: Bearer <key>"; /health and /v1/status are open.`
        : "Auth: off (KHAN_API_KEYS is not set): every request is accepted as 'anonymous'."
    );
    console.log(`Audit log: ${auditFile} (${health.entries} entries, chain ${health.integrity.ok ? "intact" : `BROKEN at entry ${health.integrity.brokenAt}`})`);
  });
}
