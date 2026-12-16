import { vi } from "vitest";
import { describe, expect, it } from "vitest";
import { listRecentRuns, listWorkflows } from "../src/services/github";
import { newJobId } from "../src/domain/job";
import type { Env } from "../src/shared/types";

/**
 * 自查发现的 bug 的回归测试。
 *
 * 每个用例对应一个真实缺陷，注释里写明「为什么原来的写法是错的」，
 * 避免将来有人"优化"回去。
 */

function env(overrides: Partial<Env> = {}): Env {
  return {
    GITHUB_TOKEN: "t",
    GITHUB_OWNER: "o",
    GITHUB_REPO: "r",
    GITHUB_REF: "main",
    EDGE_RELAY_KV: {} as KVNamespace,
    RELAY_TOKEN: "rt",
    RELAY_PASSWORD: "pw",
    ...overrides,
  };
}

function stubGitHub(runs: unknown[]): void {
  vi.stubGlobal("fetch", async () =>
    Response.json({ workflow_runs: runs }),
  );
}

describe("listRecentRuns — 用 created_at 而非 updated_at 过滤", () => {
  it("excludes an old run that is still updating", async () => {
    // 真实场景：一个 20 分钟前创建、仍在运行的 run，其 updated_at 是
    // "几秒前"。若按 updated_at 过滤，它会被当成"刚触发的 run"而绑到
    // 新任务上——新任务从此一直显示那个老 run 的状态。
    const now = Date.now();
    stubGitHub([
      {
        id: 900,
        name: "old",
        status: "in_progress",
        conclusion: null,
        event: "workflow_dispatch",
        created_at: new Date(now - 20 * 60_000).toISOString(), // 20 分钟前创建
        updated_at: new Date(now - 5_000).toISOString(), // 但 5 秒前刚更新
        run_started_at: new Date(now - 20 * 60_000).toISOString(),
      },
      {
        id: 901,
        name: "new",
        status: "queued",
        conclusion: null,
        event: "workflow_dispatch",
        created_at: new Date(now - 500).toISOString(),
        updated_at: new Date(now - 400).toISOString(),
        run_started_at: null,
      },
    ]);

    // sinceMs = 1 秒前触发的新任务
    const runs = await listRecentRuns(env(), "w.yml", now - 1_000);
    expect(runs.map((r) => r.run_id)).toEqual([901]);
  });

  it("does not drop runs when created_at is missing", async () => {
    // 曾经的写法：Date.parse(r.created_at || "0")
    // Date.parse("0") 返回 2000-01-01（946656000000），不是 NaN。
    // 于是"缺字段"被判成"2000 年创建"，所有 run 都被滤掉。
    const now = Date.now();
    stubGitHub([
      {
        id: 902,
        name: "no-created-at",
        status: "queued",
        conclusion: null,
        event: "workflow_dispatch",
        // created_at 故意缺失
        updated_at: new Date(now).toISOString(),
        run_started_at: null,
      },
    ]);
    const runs = await listRecentRuns(env(), "w.yml", now - 1_000);
    expect(runs.map((r) => r.run_id)).toEqual([902]);
  });

  it("keeps only workflow_dispatch runs", async () => {
    const now = Date.now();
    stubGitHub([
      {
        id: 903,
        name: "push-triggered",
        status: "completed",
        conclusion: "success",
        event: "push",
        created_at: new Date(now).toISOString(),
        updated_at: new Date(now).toISOString(),
        run_started_at: new Date(now).toISOString(),
      },
    ]);
    const runs = await listRecentRuns(env(), "w.yml", now - 1_000);
    expect(runs).toEqual([]);
  });

  it("returns newest first", async () => {
    const now = Date.now();
    stubGitHub([
      {
        id: 905,
        name: "b",
        status: "queued",
        conclusion: null,
        event: "workflow_dispatch",
        created_at: new Date(now).toISOString(),
        updated_at: new Date(now).toISOString(),
        run_started_at: null,
      },
      {
        id: 904,
        name: "a",
        status: "queued",
        conclusion: null,
        event: "workflow_dispatch",
        created_at: new Date(now - 100).toISOString(),
        updated_at: new Date(now - 100).toISOString(),
        run_started_at: null,
      },
    ]);
    const runs = await listRecentRuns(env(), "w.yml", now - 1_000);
    expect(runs.map((r) => r.run_id)).toEqual([905, 904]);
  });
});

describe("newJobId — 时间前缀让 KV 字典序等于时间序", () => {
  it("sorts newer jobs first as plain strings", () => {
    // KV 的 list() 按 key 字典序返回。job_id 若用随机 UUID，字典序与
    // 创建时间无关——任务超过 limit 条后，取到的是"字典序最小的 N 个"
    // 而非"最新的 N 个"，新任务可能永远不显示。
    const older = newJobId(1_700_000_000_000);
    const newer = newJobId(1_700_000_001_000);

    // 逆序前缀：更新的 job_id 字符串更小，因此排在前面
    expect(newer < older).toBe(true);
  });

  it("is unique even within the same millisecond", () => {
    const ts = 1_700_000_000_000;
    const ids = new Set(Array.from({ length: 200 }, () => newJobId(ts)));
    expect(ids.size).toBe(200);
  });

  it("stays opaque — no repo or timing info leaked beyond ordering", () => {
    const id = newJobId(1_700_000_000_000);
    expect(id).toMatch(/^[0-9a-z]{11}-[0-9a-f]{8}$/);
  });
});

describe("listWorkflows — 只返回构建流水线（按 inputs 语义判定）", () => {
  const WITH_APK = `
name: x
on:
  workflow_dispatch:
    inputs:
      apk_url:
        description: 'apk'
        required: true
`;

  const WITHOUT_APK = `
name: y
on:
  workflow_dispatch:
    inputs:
      something:
        description: 'nope'
        required: false
`;

  /**
   * 判定是「语义」的：要解析每个候选 workflow 的 yml inputs，
   * 所以 stub 必须同时答 `/actions/workflows`（列表）和
   * `/contents/.github/workflows/<file>`（yml 原文）。
   */
  function stubWorkflows(list: unknown[], ymls: Record<string, string>): void {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.includes("/contents/.github/workflows/")) {
        const file = decodeURIComponent(url.split("/contents/.github/workflows/")[1].split("?")[0]);
        const yml = ymls[file];
        if (yml === undefined) return new Response("not found", { status: 404 });
        return new Response(yml, { status: 200 });
      }
      return Response.json({ workflows: list });
    });
  }

  const wf = (path: string, state = "active") => ({
    id: 1,
    name: path,
    path,
    state,
  });

  it("keeps workflows that declare an apk_url dispatch input", async () => {
    stubWorkflows(
      [
        wf(".github/workflows/protect-modules.yml"),
        wf(".github/workflows/uncheck.yml"),
      ],
      { "protect-modules.yml": WITH_APK, "uncheck.yml": WITH_APK },
    );
    const result = await listWorkflows(env());
    expect(result.map((w) => w.file_name)).toEqual([
      "protect-modules.yml",
      "uncheck.yml",
    ]);
  });

  it("excludes a workflow_dispatch without an apk_url input", async () => {
    stubWorkflows(
      [wf(".github/workflows/protect-modules.yml"), wf(".github/workflows/other.yml")],
      { "protect-modules.yml": WITH_APK, "other.yml": WITHOUT_APK },
    );
    const result = await listWorkflows(env());
    expect(result.map((w) => w.file_name)).toEqual(["protect-modules.yml"]);
  });

  it("excludes helper workflows by keyword hint without fetching yml", async () => {
    // notify-json-mirror.yml 是真实的辅助 workflow：`workflow_dispatch:` 下
    // 根本没有 inputs: 子块。两层都能挡住它——关键词粗筛 + 解析后无 apk_url。
    let fetched = 0;
    // protect-modules 需要解析，notify 被关键词直接挡掉（只 fetch 一次 yml）
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.includes("/contents/")) {
        fetched++;
        return new Response(WITH_APK, { status: 200 });
      }
      return Response.json({
        workflows: [
          wf(".github/workflows/protect-modules.yml"),
          wf(".github/workflows/notify-json-mirror.yml"),
        ],
      });
    });
    const result = await listWorkflows(env());
    expect(result.map((w) => w.file_name)).toEqual(["protect-modules.yml"]);
    expect(fetched).toBe(1);
  });

  it("still excludes inactive workflows", async () => {
    stubWorkflows(
      [
        wf(".github/workflows/protect-modules.yml", "disabled_manually"),
        wf(".github/workflows/protect-other.yml"),
      ],
      { "protect-modules.yml": WITH_APK, "protect-other.yml": WITH_APK },
    );
    const result = await listWorkflows(env());
    expect(result.map((w) => w.file_name)).toEqual(["protect-other.yml"]);
  });

  it("returns empty when nothing declares apk_url", async () => {
    stubWorkflows([wf(".github/workflows/build.yml")], { "build.yml": WITHOUT_APK });
    const result = await listWorkflows(env());
    expect(result).toEqual([]);
  });
});
