import { once } from "node:events";
import { version } from "../package.json";

type Id = string | number | null;

function failure(id: Id, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAcpObject(value: unknown): value is Record<string, unknown> {
  return isObject(value) && (value._meta == null || isObject(value._meta));
}

// Check known v1 fields without rejecting future client extensions.
function validClientInfo(info: unknown): boolean {
  return info == null || (isAcpObject(info) &&
    typeof info.name === "string" && typeof info.version === "string" &&
    (info.title == null || typeof info.title === "string"));
}

function validClientCapabilities(caps: unknown): boolean {
  if (caps === undefined) return true;
  if (!isAcpObject(caps)) return false;
  const { terminal, fs } = caps;
  if (terminal !== undefined && typeof terminal !== "boolean") return false;
  return fs === undefined || (isAcpObject(fs) &&
    (fs.readTextFile === undefined || typeof fs.readTextFile === "boolean") &&
    (fs.writeTextFile === undefined || typeof fs.writeTextFile === "boolean"));
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function reply(line: Uint8Array) {
  let request: unknown;
  try {
    request = JSON.parse(utf8.decode(line));
  } catch {
    return failure(null, -32700, "Parse error");
  }

  if (!isObject(request) || request.jsonrpc !== "2.0") {
    return failure(null, -32600, "Invalid Request");
  }
  const { id, method, params } = request;
  // Never reply to a response, even if its ID is unfamiliar.
  if (method === undefined && ("result" in request || "error" in request)) return;
  if (typeof method !== "string" ||
      (id !== undefined && id !== null && typeof id !== "string" &&
       !(typeof id === "number" && Number.isSafeInteger(id)))) {
    return failure(null, -32600, "Invalid Request");
  }
  if (id === undefined) return; // Notification
  if (method !== "initialize") return failure(id, -32601, "Method not found");
  if (!isAcpObject(params) || typeof params.protocolVersion !== "number" ||
      !Number.isSafeInteger(params.protocolVersion) || params.protocolVersion < 1 ||
      !validClientInfo(params.clientInfo) || !validClientCapabilities(params.clientCapabilities)) {
    return failure(id, -32602, "Invalid params");
  }

  // ACP negotiation returns our latest supported version for newer clients.
  return {
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: 1,
      agentInfo: { name: "motoko", version },
      agentCapabilities: {},
      authMethods: [],
    },
  };
}

// A missing newline must not grow the input buffer indefinitely. Discard an
// oversized frame through its delimiter, then resume on the same connection.
const maxFrameBytes = 1024 * 1024;

export async function serveAcp(): Promise<void> {
  const frame = Buffer.allocUnsafe(maxFrameBytes);
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      if (size + end - start <= maxFrameBytes) bytes.copy(frame, size, start, end);
      size += end - start;
      if (newline < 0) break;

      const response = size > maxFrameBytes
        ? failure(null, -32600, "Frame too large")
        : reply(frame.subarray(0, size));
      size = 0;
      start = newline + 1;
      if (response && !process.stdout.write(JSON.stringify(response) + "\n")) {
        await once(process.stdout, "drain");
      }
    }
  }
}
