import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/router";
import type { BuildJob, Env } from "../src/shared/types";
import { invalidateConfigCache } from "../src/services/config";
import { invalidateJobsCache } from "../src/services/job_list_cache";
import { tokenFingerprint } from "../src/services/principal";

/**
 * uncheck.yml（artifact-pipeline @ e857bd6）没有独立日志 artifact：
 * `uncheck-output` 里同时装了 work/out-*.apk 和 work/build.log。
 *
 * 跨仓库契约断掉的两个后果，都是静默的：
 *   1. GET /api/log/:jobId 精确匹配 `构建日志-build.log` → uncheck 任务永远 404；
 *   2. 产物兜底 `find(name !== 日志名)` → 把混装 zip 当加固产物给出。
 *
 * 这里钉住两边的行为：日志要能兜底到 `*-output`，产物兜底时要标出来。
 */

function fakeKv(seed: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    kv: {
      async get(k: string) {
        return store.get(k) ?? null;
      },
      async put(k: string, v: string) {
        store.set(k, v);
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
    } as unknown as KVNamespace,
  };
}

const RELAY_TOKEN = "rt";

/** 令牌主体只能读自己的任务：owner 必须是这支令牌的指纹。 */
let OWNER = "";

beforeAll(async () => {
  OWNER = await tokenFingerprint(RELAY_TOKEN);
});

function job(over: Partial<BuildJob> = {}): BuildJob {
  return {
    job_id: "abc12345",
    owner: OWNER,
    run_id: 7,
    workflow_file: "uncheck.yml",
    workflow_name: "uncheck.yml",
    protect_config: "{}",
    dpt_extra_args: "",
    display_name: "",
    status: "completed",
    conclusion: "failure",
    download_url: null,
    error: null,
    created_at_ms: 1000,
    updated_at_ms: 2000,
    ...over,
  };
}

function env(kv: KVNamespace): Env {
  return {
    GITHUB_TOKEN: "tok",
    GITHUB_OWNER: "o",
    GITHUB_REPO: "r",
    GITHUB_REF: "main",
    EDGE_RELAY_KV: kv,
    RELAY_TOKEN,
    RELAY_PASSWORD: "pw",
    RATE_LIMIT_PER_MIN: "0",
  };
}

const AUTH = { authorization: `Bearer ${RELAY_TOKEN}` };

function req(path: string): Request {
  return new Request(`https://edge-relay.test${path}`, { headers: AUTH });
}

const UNCHECK_OUTPUT = {
  name: "uncheck-output",
  archive_download_url: "https://api.github.com/repos/o/r/actions/artifacts/3/zip",
  size_in_bytes: 4_000_000,
  expired: false,
};

function stubArtifacts(artifacts: unknown[]): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = input.toString();
    if (url.includes("/artifacts")) return Response.json({ artifacts });
    return new Response("ZIP", { status: 200 });
  });
}

afterEach(() => {
  invalidateConfigCache();
  invalidateJobsCache();
  vi.unstubAllGlobals();
});

describe("GET /api/log/:jobId — uncheck 混装包兜底", () => {
  it("falls back to *-output when the exact log artifact is absent", async () => {
    stubArtifacts([UNCHECK_OUTPUT]);
    const { kv } = fakeKv({ "job:abc12345": JSON.stringify(job()) });
    const resp = await worker.fetch(req("/api/log/abc12345"), env(kv), {} as ExecutionContext);
    expect(resp.status).toBe(200);
  });

  it("still 404s and lists what exists when there is nothing log-like", async () => {
    stubArtifacts([{ name: "模块勾选加固包-未签名", expired: false, size_in_bytes: 1 }]);
    const { kv } = fakeKv({ "job:abc12345": JSON.stringify(job()) });
    const resp = await worker.fetch(req("/api/log/abc12345"), env(kv), {} as ExecutionContext);
    expect(resp.status).toBe(404);
    const body = (await resp.json()) as { error: string };
    expect(body.error).toContain("模块勾选加固包-未签名");
  });
});

describe("GET /api/artifact/:jobId — 混装包要标出来", () => {
  it("marks a *-output zip as mixed so callers don't treat it as the apk", async () => {
    stubArtifacts([UNCHECK_OUTPUT]);
    const { kv } = fakeKv({ "job:abc12345": JSON.stringify(job()) });
    const resp = await worker.fetch(req("/api/artifact/abc12345"), env(kv), {} as ExecutionContext);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("x-artifact-mixed")).toBe("1");
  });

  it("does not mark the protect product artifact", async () => {
    stubArtifacts([
      { name: "构建日志-build.log", expired: false, size_in_bytes: 1, archive_download_url: "u" },
      {
        name: "模块勾选加固包-未签名",
        expired: false,
        size_in_bytes: 9_000_000,
        archive_download_url: "https://api.github.com/repos/o/r/actions/artifacts/2/zip",
      },
    ]);
    const { kv } = fakeKv({ "job:abc12345": JSON.stringify(job({ workflow_file: "protect-modules.yml" })) });
    const resp = await worker.fetch(req("/api/artifact/abc12345"), env(kv), {} as ExecutionContext);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("x-artifact-mixed")).toBeNull();
  });
});
