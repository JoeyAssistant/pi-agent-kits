/**
 * Error taxonomy. Every failure has a stable `code`; `transient` drives retry decisions.
 * Rule of thumb: socket-level faults may be transient; protocol/logic faults never are.
 */

export type ErrorCode =
  | "protocol_error" | "text_too_long" | "line_too_long" | "first_line_timeout" | "idle_timeout"
  | "unauthorized" | "unknown_peer" | "offline" | "version_unsupported"
  | "timeout" | "queue_full" | "rate_limited" | "duplicate" | "hop_limit_exceeded"
  | "too_many_inflight" | "overloaded" | "not_found" | "session_replaced" | "aborted"
  | "internal";

export class MeshError extends Error {
  constructor(readonly code: ErrorCode, message?: string, readonly transient = false) {
    super(message ? `${code}: ${message}` : code);
    this.name = "MeshError";
  }
}

const TRANSIENT: ReadonlySet<ErrorCode> = new Set(["timeout", "internal"]);
export const isTransientCode = (c: ErrorCode): boolean => TRANSIENT.has(c);

/** Map a Node socket error to a mesh code. ECONNREFUSED/ENOENT = peer offline, not transient. */
export function socketErrorCode(e: NodeJS.ErrnoException): ErrorCode {
  switch (e.code) {
    case "ECONNREFUSED": case "ENOENT": case "EHOSTUNREACH": case "ENETUNREACH": return "offline";
    case "ETIMEDOUT": return "timeout";
    case "EACCES": case "EPERM": return "unauthorized";
    case "EPIPE": case "ECONNRESET": case "ECONNABORTED": case "EAGAIN": return "internal";
    default: return "internal";
  }
}

export function isTransientSocketError(e: NodeJS.ErrnoException): boolean {
  return isTransientCode(socketErrorCode(e));
}

/** Human-readable hint: what should the caller do next. Used in tool output and /mesh messages. */
export function hintFor(code: ErrorCode, peer?: string): string {
  const p = peer ?? "对方";
  switch (code) {
    case "offline": return `${p} 不在线（进程未运行或已退出）。节点重启后自动回归；用 /mesh status 查看在线节点。`;
    case "unknown_peer": return `找不到名为 ${p} 的节点。用 /mesh status 查看已注册的节点，或检查名字拼写。`;
    case "unauthorized": return `鉴权失败：${p} 的 token 与本机记录不一致。在 ${p} 的终端执行 /mesh stop 后 /mesh start 重新生成。`;
    case "version_unsupported": return `协议版本不兼容：${p} 运行的是旧版 pi-mesh。请两边升级到同一版本。`;
    case "queue_full": return `${p} 的排队已满，稍后重试，或改用 peer_tell 不等回复。`;
    case "rate_limited": return `对 ${p} 发送过于频繁，稍后再试。`;
    case "timeout": return `等待 ${p} 超时。请求仍在对方排队，晚到的回复会以 [mesh late-reply] 自动处理；可用 request_id 调 peer_cancel。`;
    case "too_many_inflight": return `对 ${p} 的并发请求过多，等待已有请求完成。`;
    case "duplicate": return `重复的消息 id，已忽略。`;
    case "hop_limit_exceeded": return `转发层级过深，已拒绝。`;
    case "session_replaced": return `${p} 刚切换了会话，请求未处理。稍后重试。`;
    case "aborted": return `本方已取消该请求，无需进一步处理。`;
    default: return `错误 ${code}。用 /mesh doctor 诊断，或查看 ~/.pi/agent/mesh/logs/。`;
  }
}
