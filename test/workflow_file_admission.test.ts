import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/router";
import type { Env } from "../src/shared/types";
import { clearWorkflowsCache, writeWorkflowsCache } from "../src/services/workflows_cache";
import { invalidateJobsCache } from "../src/services/job_list_cache";

/**
 * /api/build 的 workflow_file 准入（P1-2 的收窄）。
 *
 * 原先只做正则 `^[\w.-]+\.(yml|yaml)$` —— 任何持有 RELAY_TOKEN 的调用方
 * 都能填仓库里任意 workflow 文件名调 dispatch。配合 presign 不看归属，
 * 「有效令牌可触发任意 workflow」。
 *
 * 现在复用 /api/workflows 已填的 isolate 缓存做**免费的**收窄：file_name 必须
 * 在 listWorkflows() 结果里。缓存空时不判（不做额外 GitHub 调用，不误伤构建）。
 */

function kv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(k: string) {
      return store.get(k) ?? null;
    },
    async put(k: string, v: string) {
      store.set(k, v);
    },
    async delete(k: string) {
      store.delete(k);
    },
    async list(o: { prefix?: string; limit?: number } = {}) {
      return {
        keys: [...store.keys()]
          .filter((k) => k.startsWith(o.prefix ?? ""))
          .slice(0, o.limit ?? 1000)
          .map((name) => ({ name })),
        list_complete: true,
        cursor: "",
      };
    },
  } as unknown as KVNamespace;
}

function env(): Env {
  return {
    GITHUB_TOKEN: "tok",
    GITHUB_OWNER: "o",
    GITHUB_REPO: "r",
    EDGE_RELAY_KV: kv(),
    RELAY_TOKEN: "t",
    RATE_LIMIT_PER_MIN: "0",
    RUN_ID_WAIT_MS: "0",
  };
}

const ctx = { passThroughOnException() {} } as unknown as ExecutionContext;

function buildReq(workflowFile: string): Request {
  return new Request("https://x.test/api/build", {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({
      apk_url: "https://r2.example.com/apks/1.apk",
      workflow_file: workflowFile,
      protect_config: '{"modules":[]}',
    }),
  });
}

beforeEach(() => {
  clearWorkflowsCache();
  invalidateJobsCache();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = input.toString();
    if (url.includes("/dispatches")) return new Response(null, { status: 204 });
    if (url.includes("/contents/")) return new Response("on:\n  workflow_dispatch:\n    inputs:\n      apk_url:\n        required: true\n", { status: 200 });
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  });
});

describe("POST /api/build — workflow_file 必须是构建流水线", () => {
  it("rejects a workflow that is not in the cached build-workflow list", async () => {
    writeWorkflowsCache(false, [
      { id: 1, name: "protect", file_name: "protect-modules.yml", state: "active", inputs: [] },
    ]);
    const resp = await worker.fetch(buildReq("some-helper.yml"), env(), ctx);
    expect(resp.status).toBe(400);
    expect((await resp.json() as { error: string }).error).toContain("workflow_file");
  });

  it("accepts a workflow listed in the cache", async () => {
    writeWorkflowsCache(false, [
      { id: 1, name: "protect", file_name: "protect-modules.yml", state: "active", inputs: [] },
    ]);
    const resp = await worker.fetch(buildReq("protect-modules.yml"), env(), ctx);
    expect(resp.status).toBe(200);
  });

  it("does not block when the cache is cold (no extra GitHub call)", async () => {
    // 缓存空 = 未判定 → 放行，不因缓存未热身让正常构建 400
    const resp = await worker.fetch(buildReq("protect-modules.yml"), env(), ctx);
    expect(resp.status).toBe(200);
  });
});
