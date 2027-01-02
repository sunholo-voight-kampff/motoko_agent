import { expect, test } from "bun:test";
import { version } from "../package.json";

const command = [process.execPath, import.meta.dir + "/index.ts", "--acp"];
const init = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } };
const handshake = {
  jsonrpc: "2.0", id: 0,
  result: { protocolVersion: 1, agentInfo: { name: "motoko", version }, agentCapabilities: {}, authMethods: [] },
};

test("ACP returns a single handshake before EOF without starting a task", async () => {
  const child = Bun.spawn(command, {
    env: { ...process.env, TASK: "ignored", MOTOKO_JSONL_OUTPUT: "1" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  try {
    child.stdin.write(JSON.stringify(init) + "\r\n");
    await child.stdin.flush();
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let output = "";
    while (!output.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Missing handshake");
      output += decoder.decode(value, { stream: true });
    }
    expect(JSON.parse(output)).toEqual(handshake);
    child.stdin.end();
    expect((await reader.read()).done).toBe(true);
    expect(await child.exited).toBe(0);
  } finally {
    child.kill();
  }
});

test("ACP recovers after malformed frames and ignores notifications and replies", async () => {
  const input = [
    "{", "[]", "x".repeat(1024 * 1024 + 1),
    JSON.stringify({ ...init, id: "bad", params: { protocolVersion: "1" } }),
    JSON.stringify({ jsonrpc: "2.0", method: "session/cancel" }),
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
    JSON.stringify({ ...init, id: 2, method: "session/prompt" }),
    JSON.stringify({ ...init, id: "λ", params: { protocolVersion: 2 } }),
    "",
  ].join("\n");
  // Invalid UTF-8 inside an otherwise valid string must not silently change the ID.
  const invalid = ['{"jsonrpc":"2.0","id":"', new Uint8Array([0xff]), '","method":"initialize","params":{"protocolVersion":1}}\n'];
  const child = Bun.spawn(command, { stdin: new Blob([...invalid, input]), stdout: "pipe" });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const responses = output.trimEnd().split("\n").map(line => JSON.parse(line));
  expect(responses.pop()).toEqual({ ...handshake, id: "λ" });
  expect(responses.map(r => [r.id, r.error.code])).toEqual([
    [null, -32700], [null, -32700], [null, -32600], [null, -32600], ["bad", -32602], [2, -32601],
  ]);
});

test("ACP rejects mixed modes before writing anything to stdout", () => {
  const result = Bun.spawnSync([...command, "--version"]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.length).toBe(0);
  expect(result.stderr.toString()).toContain("--acp must be used alone");
});
