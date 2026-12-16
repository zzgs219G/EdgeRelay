import { describe, expect, it, vi } from "vitest";
import {
  LOG_ARTIFACT_NAME,
  fetchArtifactUrl,
  fetchLogArtifactUrl,
  listArtifacts,
  pickLogArtifact,
  pickProductArtifact,
} from "../src/services/github";
import type { Env } from "../src/shared/types";

/**
 * artifact 按名字区分。
 *
 * 早期实现只取 artifacts[0]，但流水线会上传两个 artifact
 * （构建日志 + 加固包），返回顺序不保证——可能把日志当成产物链接
 * 给用户，或者反过来。
 */

function env(): Env {
  return {
    GITHUB_TOKEN: "tok",
    GITHUB_OWNER: "zzgs219G",
    GITHUB_REPO: "apk-protect-action",
    GITHUB_REF: "main",
    EDGE_RELAY_KV: {} as KVNamespace,
    RELAY_TOKEN: "rt",
    RELAY_PASSWORD: "pw",
  };
}

const LOG = {
  name: LOG_ARTIFACT_NAME,
  archive_download_url: "https://api.github.com/repos/x/y/actions/artifacts/1/zip",
  size_in_bytes: 12345,
  expired: false,
};

const APK = {
  name: "模块勾选加固包-未签名",
  archive_download_url: "https://api.github.com/repos/x/y/actions/artifacts/2/zip",
  size_in_bytes: 9_000_000,
  expired: false,
};

function stubArtifacts(artifacts: unknown[]): void {
  vi.stubGlobal("fetch", async () => Response.json({ artifacts }));
}

describe("listArtifacts", () => {
  it("returns all artifacts with metadata", async () => {
    stubArtifacts([LOG, APK]);
    const result = await listArtifacts(env(), 123);
    expect(result).toHaveLength(2);
    expect(result[0].name).toBe(LOG_ARTIFACT_NAME);
    expect(result[1].size_in_bytes).toBe(9_000_000);
  });

  it("returns empty on upstream error instead of throwing", async () => {
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 500 }));
    expect(await listArtifacts(env(), 123)).toEqual([]);
  });
});

describe("fetchLogArtifactUrl", () => {
  it("picks the log artifact regardless of order", async () => {
    // 关键：日志排在第二位也要能选中
    stubArtifacts([APK, LOG]);
    expect(await fetchLogArtifactUrl(env(), 123)).toBe(LOG.archive_download_url);
  });

  it("returns null when log artifact is missing", async () => {
    stubArtifacts([APK]);
    expect(await fetchLogArtifactUrl(env(), 123)).toBeNull();
  });

  it("skips expired artifacts", async () => {
    stubArtifacts([{ ...LOG, expired: true }]);
    expect(await fetchLogArtifactUrl(env(), 123)).toBeNull();
  });
});

/**
 * uncheck.yml（zzgs219G/artifact-pipeline @ e857bd6）只有 `uncheck-output`：
 * work/out-*.apk + work/build.log 打在同一个 artifact 里，**没有**
 * `构建日志-build.log`。按精确名匹配的老逻辑在这里两条同时失效：
 * 日志 404，产物把混装 zip 当 apk 给出去。
 *
 * 实测：uncheck 任务点「下载日志」→ 404 且提示里列出的现有 artifact
 * 就是 uncheck-output。这是跨仓库契约断掉，不是美观问题。
 */
const UNCHECK_OUTPUT = {
  name: "uncheck-output",
  archive_download_url: "https://api.github.com/repos/x/y/actions/artifacts/3/zip",
  size_in_bytes: 4_000_000,
  expired: false,
};

describe("uncheck-output — 日志与产物混装", () => {
  it("treats *-output as the log artifact when no separate log exists", async () => {
    stubArtifacts([UNCHECK_OUTPUT]);
    expect(await fetchLogArtifactUrl(env(), 123)).toBe(UNCHECK_OUTPUT.archive_download_url);
  });

  it("prefers the exact log artifact over *-output when both exist", async () => {
    stubArtifacts([UNCHECK_OUTPUT, LOG]);
    expect(await fetchLogArtifactUrl(env(), 123)).toBe(LOG.archive_download_url);
  });

  it("still exposes *-output as the product fallback (mixed zip)", async () => {
    // 混装包是 uncheck 唯一的产物来源；但名字得以 -output 结尾，
    // 调用方（artifact_download.ts）据此在响应头标 x-artifact-mixed。
    stubArtifacts([UNCHECK_OUTPUT]);
    expect(await fetchArtifactUrl(env(), 123)).toBe(UNCHECK_OUTPUT.archive_download_url);
  });

  it("pickLogArtifact / pickProductArtifact keep the expired guard", () => {
    expect(pickLogArtifact([{ ...UNCHECK_OUTPUT, expired: true }])).toBeNull();
    expect(pickProductArtifact([{ ...UNCHECK_OUTPUT, expired: true }])).toBeNull();
  });
});

describe("fetchArtifactUrl — 产物兜底", () => {
  it("never returns the log artifact as the build output", async () => {
    // 这是原始 bug：artifacts[0] 若是日志，用户点「下载产物」拿到的
    // 是一个 build.log 的 zip。
    stubArtifacts([LOG, APK]);
    expect(await fetchArtifactUrl(env(), 123)).toBe(APK.archive_download_url);
  });

  it("returns null when only the log exists (failed build)", async () => {
    // 失败的任务只有日志，没有加固包——此时不该给一个假产物链接
    stubArtifacts([LOG]);
    expect(await fetchArtifactUrl(env(), 123)).toBeNull();
  });
});
