// installed by herdr
// managed by herdr; reinstalling or updating the integration overwrites this file.
// add custom hooks/plugins beside this file instead of editing it.
// HERDR_INTEGRATION_ID=pi
// HERDR_INTEGRATION_VERSION=11
// @ts-nocheck

import net from "node:net";
import path from "node:path";

const source = "herdr:pi";

type HerdrTarget = {
  socketEndpoint: string;
  paneId: string;
};

function isChildSession(): boolean {
  return (
    Boolean(process.env.PI_FABRIC_PARENT_RUN?.trim()) ||
    Number(process.env.PI_FABRIC_DEPTH) > 0 ||
    process.env.PI_DELEGATE_CHILD === "1"
  );
}

// Read the Herdr environment when reporting, never at module load: a shared
// extension host can load this module once for several terminal windows and
// scope process.env to the calling window.
function currentTarget(): HerdrTarget | undefined {
  if (isChildSession()) {
    return undefined;
  }
  const socketPath = process.env.HERDR_SOCKET_PATH;
  const paneId = process.env.HERDR_PANE_ID;
  if (process.env.HERDR_ENV !== "1" || !socketPath || !paneId) {
    return undefined;
  }
  return {
    socketEndpoint: process.platform === "win32" ? `\\\\.\\pipe\\${socketPath}` : socketPath,
    paneId,
  };
}

function sendRequestAttempt(
  target: HerdrTarget,
  request: unknown,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (delivered: boolean) => {
      if (done) return;
      done = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      socket.destroy();
      resolve(delivered);
    };

    const socket = net.createConnection(target.socketEndpoint);
    socket.on("error", () => finish(false));
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", () => finish(true));
    socket.on("end", () => finish(false));
    timeout = setTimeout(() => finish(false), timeoutMs);
    timeout.unref?.();
  });
}

async function sendRequest(target: HerdrTarget, request: unknown): Promise<void> {
  if (await sendRequestAttempt(target, request, 500)) {
    return;
  }
  await sendRequestAttempt(target, request, 1500);
}

type AgentState = "working" | "blocked" | "idle";

type QueuedState = {
  target: HerdrTarget;
  state: AgentState;
  message?: string;
  seq: number;
};

type SessionRef = {
  id?: string;
  path?: string;
};

let reportSeq = Date.now() * 1000;

function nextReportSeq(): number {
  reportSeq += 1;
  return reportSeq;
}

function readSessionRef(ctx: any): SessionRef {
  const ref: SessionRef = {};
  try {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (
      typeof file === "string" &&
      (path.posix.isAbsolute(file) || path.win32.isAbsolute(file))
    ) {
      ref.path = file;
    }
  } catch {}

  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (typeof id === "string" && id.length > 0) {
      ref.id = id;
    }
  } catch {}
  return ref;
}

function sessionRefParams(ref: SessionRef): Record<string, unknown> | undefined {
  if (ref.path) {
    return { agent_session_path: ref.path };
  }
  if (ref.id) {
    return { agent_session_id: ref.id };
  }
  return undefined;
}

export default function (pi) {
  // Per-instance state: each window that loads this extension gets its own
  // session reference and report queue, even when they share one module.
  let sessionRef: SessionRef = {};
  let sendInFlight = false;
  let queuedState: QueuedState | undefined;

  function updateSessionRef(ctx: any): void {
    sessionRef = readSessionRef(ctx);
  }

  function reportSession(sessionStartSource?: string, target = currentTarget()): Promise<void> {
    const params = sessionRefParams(sessionRef);
    if (!target || !params) {
      return Promise.resolve();
    }

    return sendRequest(target, {
      id: `${source}:session:${Date.now()}:${Math.random().toString(36).slice(2)}`,
      method: "pane.report_agent_session",
      params: {
        pane_id: target.paneId,
        source,
        agent: "pi",
        seq: nextReportSeq(),
        session_start_source: sessionStartSource,
        ...params,
      },
    });
  }

  function sendState(next: QueuedState): Promise<void> {
    return sendRequest(next.target, {
      id: `${source}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
      method: "pane.report_agent",
      params: {
        pane_id: next.target.paneId,
        source,
        agent: "pi",
        state: next.state,
        message: next.message,
        seq: next.seq,
        ...sessionRefParams(sessionRef),
      },
    });
  }

  function queueState(target: HerdrTarget, state: AgentState, message?: string): void {
    queuedState = { target, state, message, seq: nextReportSeq() };
    if (!sendInFlight) {
      void drainStateQueue();
    }
  }

  async function drainStateQueue(): Promise<void> {
    if (sendInFlight) {
      return;
    }

    sendInFlight = true;
    try {
      while (queuedState) {
        const next = queuedState;
        queuedState = undefined;
        await sendState(next);
      }
    } finally {
      sendInFlight = false;
      if (queuedState) {
        void drainStateQueue();
      }
    }
  }

  let agentActive = false;
  let blockedCount = 0;
  // Raises of herdr:busy from other extensions: work this session still runs,
  // such as background subagents, after its own turn has settled.
  let busyCount = 0;
  let blockedMessage: string | undefined;
  let lastState: AgentState | undefined;
  let lastMessage: string | undefined;
  let rootSession = false;

  function desiredState() {
    if (blockedCount > 0) {
      return { state: "blocked" as const, message: blockedMessage };
    }
    if (agentActive || busyCount > 0) {
      return { state: "working" as const, message: undefined };
    }
    return { state: "idle" as const, message: undefined };
  }

  function publishState(force = false, target = currentTarget()) {
    if (!target) {
      return;
    }
    const next = desiredState();
    if (!force && next.state === lastState && next.message === lastMessage) {
      return;
    }
    lastState = next.state;
    lastMessage = next.message;
    queueState(target, next.state, next.message);
  }

  pi.events.on("herdr:blocked", (data) => {
    if (!rootSession || isChildSession()) {
      return;
    }
    if (!data?.active) {
      blockedCount = Math.max(0, blockedCount - 1);
      if (blockedCount === 0) {
        blockedMessage = undefined;
      }
      publishState();
      return;
    }

    blockedCount += 1;
    blockedMessage = data.label;
    publishState();
  });

  pi.events.on("herdr:busy", (data) => {
    if (!rootSession || isChildSession()) {
      return;
    }
    busyCount = data?.active ? busyCount + 1 : Math.max(0, busyCount - 1);
    publishState();
  });

  pi.on("session_start", async (event, ctx) => {
    const target = currentTarget();
    // TUI only: RPC/JSON/print modes are headless (no PTY herdr can display),
    // and RPC still reports hasUI=true, so mode is the reliable gate.
    if (ctx?.mode !== "tui" || isChildSession() || !target) {
      rootSession = false;
      return;
    }
    rootSession = true;
    updateSessionRef(ctx);
    await reportSession(event?.reason, target);
    // A reload can replace this extension mid-run without emitting another agent_start.
    agentActive = ctx?.isIdle?.() === false;
    publishState(true, target);
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!rootSession || ctx?.mode !== "tui" || isChildSession()) {
      return;
    }
    updateSessionRef(ctx);
    void reportSession();
    agentActive = true;
    publishState();
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!rootSession || ctx?.mode !== "tui" || isChildSession() || ctx?.isIdle?.() !== true) {
      return;
    }

    agentActive = false;
    publishState();
  });
}
