import assert from "node:assert/strict";
import test from "node:test";
import { parseJsonResponse, readApiErrorMessage } from "./api.ts";

test("parseJsonResponse returns parsed JSON on 200 OK", async () => {
  const res = new Response(JSON.stringify({ translatedText: "Hello" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  const data = await parseJsonResponse<{ translatedText: string }>(res);
  assert.equal(data.translatedText, "Hello");
});

test("parseJsonResponse throws French error when server returns HTML doctype", async () => {
  const res = new Response("<!doctype html><html><body>SPA</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html" },
  });
  await assert.rejects(
    () => parseJsonResponse(res),
    /page HTML reçue au lieu de JSON/
  );
});

test("parseJsonResponse surfaces 413 payload limit message clearly", async () => {
  const res = new Response("<!doctype html><html>413 Too Large</html>", {
    status: 413,
    headers: { "Content-Type": "text/html" },
  });
  const msg = await readApiErrorMessage(res);
  assert.match(msg, /28 Mo max/);
});

test("parseJsonResponse throws JSON error message on API error status", async () => {
  const res = new Response(JSON.stringify({ error: "Quota atteint" }), {
    status: 429,
    headers: { "Content-Type": "application/json" },
  });
  await assert.rejects(() => parseJsonResponse(res), /Quota atteint/);
});
