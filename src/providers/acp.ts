import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { processInfo, reapGroup, type GroupIdentity } from "../host/hoststate.ts";
import type { HostSpec } from "../host/protocol.ts";
import {
  Failure, sanitizeToolOptionalFields, transportFailure,
  type Capabilities, type ProviderSession, type SessionHooks, type ToolOptionalData,
} from "../host/session.ts";
import { mapAcpToolCall, type AcpToolCallInput, type ToolEventPayload } from "./acp-tools.ts";
import { JsonRpc, RpcError, RpcTransportError, type RpcId } from "./jsonrpc.ts";
import { isCanonicalReportPath, logReportWrite } from "./policy.ts";

export interface AcpAgent {
  args: readonly string[];
  cachedAuthMethod?: string;
  /** Appended to the sign-in failure's message. */
  signInHint?: string;
  modes?: Record<HostSpec["approvals"], string>;
  addJobDirectory?: boolean;
  reportWriteTarget?: (input: Record<string, unknown>) => unknown;
  /** Built-in operation names whose single-file edit may be the report write. */
  reportWriteTools?: readonly string[];
}

type SessionSpec = Pick<HostSpec, "command" | "workdir" | "jobDir" | "model" | "effort" | "approvals">;

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
const id = z.string().min(1);
const record = z.record(z.string(), z.unknown());
const initialization = z.object({
  protocolVersion: z.number(),
  authMethods: z.array(z.object({ id })).default([]),
  agentCapabilities: z.object({
    sessionCapabilities: z.object({ additionalDirectories: z.object({}).nullish() }).nullish(),
  }).nullish(),
});
const selectValue = z.object({ value: id });
const selectOption = z.object({
  id,
  category: id.optional(),
  type: z.literal("select"),
  currentValue: id,
  options: z.array(z.union([selectValue, z.object({ options: z.array(selectValue) })])),
});
const configOptions = z.array(z.unknown()).default([]);
const newSession = z.object({
  sessionId: id,
  configOptions,
  modes: z.object({ currentModeId: id, availableModes: z.array(z.object({ id })) }).nullish(),
  models: z.object({ currentModelId: id }).nullish(),
});
const updateSchema = z.object({ sessionId: id, update: record });
const chunkSchema = z.object({ type: z.literal("text"), text: z.string() });
const toolSchema = z.object({
  toolCallId: id,
  name: z.string().nullish(),
  title: z.string().nullish(),
  kind: z.string().nullish(),
  status: z.string().nullish(),
  locations: z.array(z.object({ path: id })).nullish(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  content: z.unknown().optional(),
  progress: z.unknown().optional(),
});
const permissionSchema = z.object({
  sessionId: id,
  toolCall: toolSchema,
  options: z.array(z.object({ optionId: id, kind: id })),
});
const stopReasonSchema = z.object({ stopReason: id });
const cancelled = { outcome: { outcome: "cancelled" } };
const permissionMethod = "session/request_permission";

interface ActiveTurn {
  id: string;
  cancel: AbortController;
  finished: Promise<void>;
  message: string;
  /** What the turn's tool updates said about each call, so a permission request that sends only the ID can be shown. */
  tools: Map<string, ToolCall>;
  /** Last mapped tool payload per call ID for sparse tool_call_update enrichment. */
  toolMeta: Map<string, ToolEventPayload>;
}

type ToolCall = z.infer<typeof toolSchema>;

/** Paths named by a tool call's structured change content, or null when that content is ambiguous. */
function contentChangePaths(content: unknown): string[] | null {
  if (content === undefined || content === null) return [];
  if (!Array.isArray(content)) return null;
  const paths: string[] = [];
  for (const entry of content) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const rec = entry as Record<string, unknown>;
    if (rec.type === "diff" || typeof rec.path === "string") {
      if (typeof rec.path !== "string" || rec.path.length === 0) return null;
      paths.push(rec.path);
    }
  }
  return paths;
}

/** ACP updates send only changed fields, so fill a call's gaps from what earlier updates said. */
function mergeTool(known: ToolCall | undefined, next: ToolCall): ToolCall {
  if (!known) return next;
  const merged: ToolCall = { ...known };
  for (const [key, value] of Object.entries(next)) {
    if (value !== undefined && value !== null) (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}

function asAcpContent(value: unknown): AcpToolCallInput["content"] {
  if (!Array.isArray(value)) return null;
  const entries: Array<{ type: string; path?: string; diff?: string }> = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.type !== "string") continue;
    entries.push({
      type: rec.type,
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec.diff === "string" ? { diff: rec.diff } : {}),
    });
  }
  return entries;
}

function asAcpProgress(value: unknown): AcpToolCallInput["progress"] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  return { current: rec.current, total: rec.total, label: rec.label };
}

function acpToolOptionalFields(
  update: ToolCall,
  known: ToolCall,
  previous?: Partial<ToolEventPayload>,
): { payload?: ToolEventPayload; optional: ToolOptionalData } {
  try {
    const input: AcpToolCallInput = {
      toolCallId: known.toolCallId,
      title: known.title ?? null,
      kind: known.kind ?? null,
      status: update.status ?? known.status ?? null,
      locations: known.locations ?? null,
      rawInput: known.rawInput,
      rawOutput: known.rawOutput,
      content: asAcpContent(known.content) ?? null,
      progress: asAcpProgress(update.progress) ?? null,
    };
    const payload = mapAcpToolCall(input, previous);
    const { id: _id, status: _status, title: _title, ...optional } = payload;
    return { payload, optional: sanitizeToolOptionalFields(optional) };
  } catch {
    return { optional: {} };
  }
}

function checked<T>(schema: z.ZodType<T>, value: unknown, method: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RpcTransportError(`Invalid ACP payload (${method})`);
  return result.data;
}

function classify(error: unknown, fallback: Failure["class"] = "provider", signInHint?: string): Failure {
  const parsed = Failure.safeParse(error);
  if (parsed.success) return parsed.data;
  if (error instanceof RpcTransportError) return transportFailure(error.message);
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    return { class: "not_installed", message: "ACP agent is not installed", code: "ENOENT", retryable: false };
  }
  const code = error instanceof RpcError ? String(error.code) : null;
  const message = error instanceof Error ? error.message : "ACP agent failed";
  const data = record.safeParse(error instanceof RpcError ? error.data : null).data ?? {};
  const quota = record.safeParse(data.quota).data;
  if (code === "429" || quota || /usage[_ -]?limit|rate[_ -]?limit|(?:allowance|quota) (?:is |has been )?(?:exhausted|exceeded)/i.test(message)) {
    const reset = quota?.resetsAtMs ?? data.resetAt ?? data.reset_at
      ?? /\bresets?\s+(?:at\s+)?(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))/i.exec(message)?.[1];
    const time = typeof reset === "number" ? new Date(reset) : typeof reset === "string" ? new Date(reset) : null;
    return { class: "usage_limit", message, code, retryable: true,
      ...(time && Number.isFinite(time.getTime()) ? { resetAt: time.toISOString() } : {}) };
  }
  if (fallback === "sign_in" || code === "-32000" || data.kind === "authRequired"
    || /auth(?:entication|orization)?[._ -]?(?:is[._ -]?)?(?:required|failed)|not (?:logged|signed) in|unauthenticated|unauthorized|invalid api key|no api key|missing api key|api key (?:is )?(?:invalid|missing|not (?:set|configured|provided))|missing credential/i.test(message)) {
    return {
      class: "sign_in",
      message: `ACP sign-in is required. ${signInHint ?? "Sign in with the worker CLI."}`,
      code, retryable: false,
    };
  }
  return { class: fallback, message, code, retryable: false };
}

function options(value: unknown[]): z.infer<typeof selectOption>[] {
  return value.flatMap((entry) => {
    const parsed = selectOption.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export class AcpSession implements ProviderSession {
  private readonly spec: SessionSpec;
  private readonly hooks: SessionHooks;
  private readonly agent: AcpAgent;
  private child: ChildProcessWithoutNullStreams | undefined;
  private rpc: JsonRpc | undefined;
  private group: GroupIdentity | undefined;
  private sessionId: string | undefined;
  private active: ActiveTurn | undefined;
  private closing: Promise<void> | undefined;
  private stderrTail = "";
  private exited = false;
  private modelList: Capabilities["modelList"] = "none";

  constructor(spec: SessionSpec, hooks: SessionHooks, agent: AcpAgent) {
    this.spec = spec;
    this.hooks = hooks;
    this.agent = agent;
  }

  get capabilities(): Capabilities {
    return { approvals: true, questions: false, interrupt: true, modelList: this.modelList };
  }

  private async connect(authOnly = false) {
    if (this.child || this.closing) throw new RpcTransportError("ACP session can only be opened once");
    const rpc = this.spawnAgent();
    const timeout = authOnly ? 4_000 : undefined;
    const init = checked(initialization, await rpc.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "rex-pack", version },
    }, timeout), "initialize");
    if (init.protocolVersion !== 1) throw new RpcTransportError(`Unsupported ACP version ${init.protocolVersion}`);
    const methodId = this.agent.cachedAuthMethod;
    if (!methodId) return { rpc, init, authenticated: false };
    if (!init.authMethods.some((method) => method.id === methodId)) {
      throw classify(new Error("Cached authentication is unavailable"), "sign_in", this.agent.signInHint);
    }
    try {
      await rpc.call("authenticate", { methodId }, timeout);
    } catch (error) {
      throw classify(error, error instanceof RpcError ? "sign_in" : "provider", this.agent.signInHint);
    }
    return { rpc, init, authenticated: true };
  }

  async checkAuth(): Promise<"signed_in" | "signed_out" | "unverified"> {
    try {
      return (await this.connect(true)).authenticated ? "signed_in" : "unverified";
    } catch (error) {
      return classify(error, "provider", this.agent.signInHint).class === "sign_in" ? "signed_out" : "unverified";
    } finally {
      await this.close().catch(() => {});
    }
  }

  async open(): Promise<{ model: string | null; account: null; effective: Record<string, unknown>; nativeSessionId: string }> {
    try {
      const { rpc, init } = await this.connect();
      const addJobDirectory = this.agent.addJobDirectory
        && init.agentCapabilities?.sessionCapabilities?.additionalDirectories != null;
      const ready = checked(newSession, await rpc.call("session/new", {
        cwd: this.spec.workdir, mcpServers: [],
        ...(addJobDirectory ? { additionalDirectories: [this.spec.jobDir] } : {}),
      }), "session/new");
      let config = options(ready.configOptions);
      this.modelList = config.some((option) => option.category === "model" || option.id === "model") ? "authoritative" : "none";
      for (const { category, configId, value } of [
        { category: "model", configId: "model", value: this.spec.model },
        { category: "thought_level", configId: "reasoning_effort", value: this.spec.effort },
      ]) {
        if (value === null) continue;
        const option = config.find((entry) => entry.category === category || entry.id === configId);
        const choices = option?.options.flatMap((entry) => "options" in entry ? entry.options : [entry]);
        if (!option || !choices?.some((entry) => entry.value === value)) {
          throw {
            class: "model_unavailable",
            message: `ACP does not offer ${configId} ${value}${choices?.length ? ` (available: ${choices.map((entry) => entry.value).join(", ")})` : ""}`,
            code: null, retryable: false,
          } satisfies Failure;
        }
        const response = await rpc.call("session/set_config_option", {
          sessionId: ready.sessionId, configId: option.id, value,
        }).catch((error: unknown) => {
          throw classify(error, "model_unavailable", this.agent.signInHint);
        });
        config = options(checked(z.object({ configOptions }), response, "session/set_config_option").configOptions);
        if (config.find((entry) => entry.id === option.id)?.currentValue !== value) {
          throw { class: "model_unavailable", message: `ACP did not select ${configId} ${value}`, code: null, retryable: false } satisfies Failure;
        }
      }
      const modeId = this.agent.modes?.[this.spec.approvals];
      if (modeId) {
        if (!ready.modes?.availableModes.some((mode) => mode.id === modeId)) {
          throw new Error(`ACP does not offer approval mode ${modeId}`);
        }
        await rpc.call("session/set_mode", { sessionId: ready.sessionId, modeId });
      }
      this.sessionId = ready.sessionId;
      return {
        model: config.find((option) => option.category === "model" || option.id === "model")?.currentValue
          ?? ready.models?.currentModelId ?? null,
        account: null,
        nativeSessionId: ready.sessionId,
        effective: {
          protocolVersion: 1, cwd: this.spec.workdir,
          reasoningEffort: config.find((option) => option.category === "thought_level" || option.id === "reasoning_effort")?.currentValue ?? null,
          ...(modeId ? { approvalMode: modeId } : {}),
        },
      };
    } catch (error) {
      this.closeAfterFault();
      throw classify(error, "provider", this.agent.signInHint);
    }
  }

  async startTurn(turn: number, text: string, _commandId: string): Promise<{
    nativeTurnId: string;
    effective: Record<string, unknown>;
    confirmed: boolean;
  }> {
    if (!this.rpc || !this.sessionId || this.exited || this.closing) throw transportFailure("ACP session is closed");
    if (this.active) throw classify(new Error("An ACP turn is already active"));
    // ACP identifies the session and correlates each prompt response by RPC ID. The host
    // needs a distinct event ID for each successive turn, so use its monotonic turn number.
    const active: ActiveTurn = {
      id: `${this.sessionId}:${turn}`, cancel: new AbortController(), finished: Promise.resolve(),
      message: "", tools: new Map(), toolMeta: new Map(),
    };
    this.active = active;
    const prompt = this.rpc.call("session/prompt", {
      sessionId: this.sessionId, prompt: [{ type: "text", text }],
    }, null);
    active.finished = this.finishTurn(active, prompt);
    // The turn ID is made here, not by the agent, so it proves nothing about receipt.
    return { nativeTurnId: active.id, effective: {}, confirmed: false };
  }

  async interrupt(): Promise<void> {
    const turn = this.active;
    if (!turn) return;
    if (!turn.cancel.signal.aborted) {
      this.rpc?.notify("session/cancel", { sessionId: this.sessionId });
      turn.cancel.abort();
    }
    await turn.finished;
  }

  close(): Promise<void> {
    this.closing ??= this.stopAgent();
    return this.closing;
  }

  private async finishTurn(turn: ActiveTurn, prompt: Promise<unknown>): Promise<void> {
    let status: "completed" | "interrupted" | "failed";
    let failure: Failure | undefined;
    try {
      const { stopReason } = checked(stopReasonSchema, await prompt, "session/prompt");
      if (stopReason === "end_turn") status = "completed";
      else if (stopReason === "cancelled") status = "interrupted";
      else {
        status = "failed";
        const messages: Record<string, string> = {
          refusal: "ACP agent refused the task",
          max_tokens: "ACP agent reached its turn token limit",
          max_turn_requests: "ACP agent reached its request limit for the turn",
        };
        failure = { class: "provider", message: messages[stopReason] ?? `ACP stopped the turn (${stopReason})`, code: stopReason, retryable: false };
      }
    } catch (error) {
      status = "failed";
      failure = classify(error, "provider", this.agent.signInHint);
    }
    if (this.active !== turn) return;
    this.flushMessage(turn);
    this.active = undefined;
    this.hooks.emit({
      type: "turn.ended", nativeTurnId: turn.id, status, ...(failure === undefined ? {} : { failure }),
    });
  }

  private spawnAgent(): JsonRpc {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("REX_PACK_")) delete env[key];
    }
    env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
    const child = spawn(this.spec.command, this.agent.args, {
      cwd: this.spec.workdir, env, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4096);
    });
    const rpc = new JsonRpc(child.stdout, child.stdin, {
      notification: (method, value) => this.notification(method, value),
      request: (method, value, requestId, signal) => this.request(method, value, requestId, signal),
      fault: () => this.closeAfterFault(),
    }, { versioned: true, label: "ACP agent" });
    this.rpc = rpc;
    child.once("spawn", () => {
      if (!child.pid) return;
      try {
        const identity = processInfo(child.pid);
        if (!identity || identity.pgid !== child.pid) throw new Error("Missing detached process identity");
        this.group = { pid: child.pid, ...identity };
        this.hooks.emit({ type: "spawned", ...this.group });
      } catch {
        this.hooks.emit({ type: "spawn.unverified" });
        rpc.stop(new RpcTransportError("Could not verify the ACP agent process identity"));
        // This child is still owned by this process even if the group could not be verified.
        child.kill();
        this.closeAfterFault();
      }
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      rpc.stop(error.code === "ENOENT" ? error : new RpcTransportError(error.message));
    });
    child.once("exit", () => {
      // A descendant can retain the child's pipes past the leader's exit.
      setTimeout(() => { if (!this.exited) this.closeAfterFault(); }, 100).unref();
    });
    child.once("close", (code, signal) => {
      this.exited = true;
      rpc.stop(new RpcTransportError("ACP agent exited"));
      // Let the in-flight prompt emit its terminal event before reporting the process exit.
      setImmediate(() => this.hooks.emit({ type: "exited", code, signal, stderrTail: this.stderrTail }));
    });
    return rpc;
  }

  private closeAfterFault(): void {
    void this.close().catch(() => {
      this.hooks.emit({ type: "notice", text: "Could not confirm that the ACP agent process group stopped" });
    });
  }

  private async stopAgent(): Promise<void> {
    const child = this.child;
    this.rpc?.stop(new RpcTransportError("ACP agent closed"));
    if (!child || this.exited) return;
    const leaderExited = () => child.exitCode !== null || child.signalCode !== null;
    const reaped = this.group && !leaderExited() ? reapGroup(this.group, 2000, false, leaderExited) : null;
    child.stdin.end();
    if (reaped && await reaped) return;
    if (!leaderExited() && child.pid) await sleep(100);
    if (this.exited || !child.pid) return;
    if (!leaderExited()) throw new Error("Could not confirm that the ACP agent process group stopped");
    child.stdout.destroy();
    child.stderr.destroy();
  }

  private flushMessage(turn: ActiveTurn): void {
    if (!turn.message) return;
    this.hooks.emit({ type: "message", nativeTurnId: turn.id, text: turn.message });
    turn.message = "";
  }

  private notification(method: string, value: unknown): void {
    const turn = this.active;
    if (method !== "session/update" || !turn) return;
    const params = updateSchema.safeParse(value);
    if (!params.success || params.data.sessionId !== this.sessionId) return;
    const { update } = params.data;
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = chunkSchema.safeParse(update.content);
      if (!content.success) return;
      turn.message += content.data.text;
      this.hooks.emit({ type: "text.delta", nativeTurnId: turn.id, text: content.data.text });
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const tool = toolSchema.safeParse(update);
      if (!tool.success) return;
      const { toolCallId, status } = tool.data;
      const known = mergeTool(turn.tools.get(toolCallId), tool.data);
      turn.tools.set(toolCallId, known);
      const { payload, optional } = acpToolOptionalFields(tool.data, known, turn.toolMeta.get(toolCallId));
      if (payload) turn.toolMeta.set(toolCallId, payload);
      const terminal = status === "completed" || status === "failed";
      if (update.sessionUpdate === "tool_call" || terminal) {
        this.flushMessage(turn);
        this.hooks.emit({
          type: "tool", nativeTurnId: turn.id, id: toolCallId,
          status: terminal ? status : "started", title: known.title ?? toolCallId,
          ...optional,
        });
      }
    }
  }

  private async request(method: string, value: unknown, requestId: RpcId, signal: AbortSignal): Promise<unknown> {
    if (method !== permissionMethod) {
      throw new RpcError(-32601, "Method not supported by rex-pack");
    }
    const parsed = permissionSchema.safeParse(value);
    if (!parsed.success) throw new RpcError(-32602, "Invalid ACP permission request");
    const turn = this.active;
    if (!turn || turn.cancel.signal.aborted || parsed.data.sessionId !== this.sessionId) return cancelled;
    const { options: choices } = parsed.data;
    const toolCall = mergeTool(turn.tools.get(parsed.data.toolCall.toolCallId), parsed.data.toolCall);
    const nativeId = JSON.stringify(requestId);
    const nativeTurnId = turn.id;
    const allow = choices.find((option) => option.kind === "allow_once");
    const deny = choices.find((option) => option.kind === "reject_once");
    const selected = (option: typeof allow) => option ? {
      outcome: { outcome: "selected", optionId: option.optionId },
    } : cancelled;
    const paths = toolCall.locations?.map(({ path }) => path) ?? [];
    const [target] = paths;
    const input = record.safeParse(toolCall.rawInput).data ?? {};
    const contentPaths = contentChangePaths(toolCall.content);
    const builtInWrite = this.agent.reportWriteTools === undefined
      || (typeof toolCall.name === "string" && this.agent.reportWriteTools.includes(toolCall.name));
    const allChangePathsMatch = contentPaths !== null && contentPaths.every((path) => path === target);
    if (allow && toolCall.kind === "edit" && builtInWrite && allChangePathsMatch
      && paths.length === 1 && this.agent.reportWriteTarget?.(input) === target
      && isCanonicalReportPath(this.spec.jobDir, target)
      && logReportWrite(this.spec.jobDir, target)) {
      this.hooks.policyDecision({ outcome: "approve", method, nativeId, nativeTurnId });
      return selected(allow);
    }
    const command = input.command;
    const withdrawn = AbortSignal.any([signal, turn.cancel.signal]);
    const decision = await this.hooks.request({
      method, nativeId, nativeTurnId, blocking: true, scope: "call",
      kind: toolCall.kind === "execute" ? "command" : toolCall.kind === "edit" ? "file_change" : "permission",
      title: toolCall.title ?? toolCall.toolCallId,
      ...(typeof command === "string" ? { command, cwd: this.spec.workdir } : {}),
      ...(paths.length ? { paths } : {}),
    }, withdrawn);
    if (withdrawn.aborted || this.active !== turn) return cancelled;
    return selected(decision.kind === "approve" ? allow : decision.kind === "deny" ? deny : undefined);
  }
}
