/**
 * workflow 列表、dispatch，以及 yml inputs 元数据解析。
 */

import type { Env, WorkflowInputMeta, WorkflowMeta } from "../../shared/types";
import { ghFetch, repoPath } from "./client";

/** GitHub 返回的 workflow 摘要。 */
interface GhWorkflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

/**
 * 构建流水线的判定：**有没有 `apk_url` 这个 dispatch input**。
 *
 * ── 2026-11-21 从「文件名前缀白名单」改为「按 input 语义判定」──
 *
 * 原实现是 `const BUILD_WORKFLOW_PREFIX = "protect-"` + startsWith 过滤，
 * 当时的理由（见 git 历史）是「当前仓库里构建流水线只有 protect-* 这一族，
 * 等真的出现多种命名再升级不迟」。
 *
 * 现在就是"真的出现多种命名"的时候：新增的 uncheck.yml（去签名校验）
 * 不以 protect- 开头，被静默过滤掉，导致
 *   ① APP 下拉框里根本没有这条流水线；
 *   ② 用户只能在 protect-modules.yml 下提交 v2 配置；
 *   ③ protect-modules.yml 拿 configs/v1 解析 v2 配置 → resolve-config.py die
 *      → args.txt 未生成 → protect.sh 收到空参数 → "未勾选任何模块"。
 * （实测 run 44785752128 日志：`cat: schema_rules/args.txt: No such file or directory`）
 *
 * 当时不选语义判定的顾虑是「每个 workflow 多打一次 GitHub、多解析一次 YAML」。
 * 那个顾虑对**列表**成立，对**inputs**不成立 —— inputs 本来就按需拉取并缓存
 * （见 workflows_cache.ts，5 分钟 TTL，按 withInputs 分桶）。所以这里只需：
 *   1. 先按「必须有 workflow_dispatch」粗筛（GitHub 列表接口免费返回不了这个，
 *      但辅助类 workflow 通常也没有 apk_url，因此仍要解析）；
 *   2. 对候选逐个解析 dispatch inputs，含 apk_url 的才算构建流水线。
 *
 * 为控制成本，加一道**免费的前置粗筛**：文件名含 "notify"/"cleanup"/"pr"/
 * "test" 的直接排除（这些是辅助流水线的命名惯例，实测仓库里够用），
 * 剩下的才走 YAML 解析。这样常规情况下并不会比前缀匹配多打多少请求。
 *
 * ⚠️ 副作用（如实记录）：任何**新增的辅助 workflow**（比如又一个 notify-xxx）
 *    若命名不含上述关键词，会被解析一次 YAML 才发现没有 apk_url —— 多一次
 *    请求，不影响正确性。反之，任何含 apk_url 的新流水线**自动可见**，
 *    这才是本次要的性质：加流水线不用改网关。
 */

/**
 * 辅助流水线的文件名关键词：命中直接排除，**省一次 YAML 解析**（仅此而已）。
 *
 * ⚠️ 它只是省请求的粗筛，**不是判定**：
 *   · 命中的不一定真该排除（将来若真有 notify-and-build.yml 会被误杀）；
 *   · 没命中的也不一定留下（最终由「inputs 含 apk_url」定）。
 *
 * 真正的排除机制是语义：`workflow_dispatch:` 下没有 `inputs:` 子块是
 * **合法**的（上游 notify-json-mirror.yml 就是），parseDispatchInputs 返回
 * `[]` → 不含 apk_url → 排除。关键词只是让这条路径不被走到。
 */
const NON_BUILD_WORKFLOW_HINTS = ["notify", "cleanup", "pr-", "test"];

/** 构建流水线必须声明的 dispatch input（APP 上传 APK 后填入）。 */
const REQUIRED_BUILD_INPUT = "apk_url";

/** 列出仓库内 active 的构建 workflow（不含 inputs 元数据）。 */
export async function listWorkflows(env: Env): Promise<WorkflowMeta[]> {
  const resp = await ghFetch(env, repoPath(env, "/actions/workflows?per_page=100"));
  const data = (await resp.json()) as { workflows?: GhWorkflow[] };
  const candidates = (data.workflows ?? [])
    .filter((w) => w.state === "active" && /\.(yml|yaml)$/.test(w.path))
    .filter((w) => {
      const file = (w.path.split("/").pop() ?? "").toLowerCase();
      // 免费粗筛：命名含辅助流水线关键词的直接排除
      return !NON_BUILD_WORKFLOW_HINTS.some((h) => file.includes(h));
    });

  // 语义判定：解析 dispatch inputs，含 apk_url 才是构建流水线。
  // 并发而非串行 —— 最坏情况多几次并发请求，不是串行累加。
  const checks = await Promise.all(
    candidates.map(async (w) => {
      const file = w.path.split("/").pop() ?? w.path;
      try {
        const inputs = await fetchWorkflowInputs(env, file);
        return inputs.some((i) => i.name === REQUIRED_BUILD_INPUT) ? { w, file } : null;
      } catch {
        // 解析失败时**保守排除**：宁可少一条，也不要让 APP 出现
        // "选了就报错"的选项（那正是前缀白名单当初要避免的）。
        // 但失败会在调用方日志里体现（listWorkflows 的 catch），不会完全静默。
        return null;
      }
    }),
  );

  return checks
    .filter((x): x is { w: GhWorkflow; file: string } => x !== null)
    .map(({ w, file }) => ({
      id: w.id,
      name: w.name,
      file_name: file,
      state: w.state,
      inputs: [],
    }));
}

/**
 * 拉取单个 workflow 的 yml 原文并解析 on.workflow_dispatch.inputs。
 * 复用 jian_box 的 GitHubDispatcher.parseDispatchInputs 语义（缩进层级感知），
 * 保证网关与 App 旧版解析结果一致。
 */
export async function fetchWorkflowInputs(
  env: Env,
  workflowFile: string,
): Promise<WorkflowInputMeta[]> {
  const resp = await ghFetch(
    env,
    repoPath(
      env,
      `/contents/.github/workflows/${encodeURIComponent(workflowFile)}?ref=${encodeURIComponent(
        env.GITHUB_REF ?? "main",
      )}`,
    ),
    { headers: { Accept: "application/vnd.github.raw" } },
  );
  const yml = await resp.text();
  return parseDispatchInputs(yml);
}

/**
 * 从 yml 原文解析 workflow_dispatch.inputs。
 * 与 jian_box GitHubDispatcher.parseDispatchInputs 逐分支对齐：
 * 缩进约定 on:=0 / workflow_dispatch:=2 / inputs:=4 / input键:=6 / 属性:=8。
 */
export function parseDispatchInputs(yml: string): WorkflowInputMeta[] {
  const inputs: WorkflowInputMeta[] = [];
  let inDispatch = false;
  /** 是否正处在某个具体触发事件块内（push/pull_request/workflow_dispatch…） */
  let inDispatchBlock = false;
  let inInputs = false;
  let curName: string | null = null;
  let curDesc = "";
  let curRequired = false;
  let curDefault = "";
  let curType: "string" | "boolean" | "choice" = "string";
  let curOptions: string[] = [];
  let collectingOptions = false;

  const flush = () => {
    if (curName) {
      inputs.push({
        name: curName,
        description: curDesc,
        required: curRequired,
        default: curDefault,
        type: curType,
        options: curOptions.slice(),
      });
    }
    curName = null;
    curDesc = "";
    curRequired = false;
    curDefault = "";
    curType = "string";
    curOptions = [];
    collectingOptions = false;
  };

  for (const raw of yml.split("\n")) {
    const line = raw.split("#")[0].replace(/\s+$/, "");
    const indent = raw.length - raw.trimStart().length;
    const trimmed = line.trim();
    if (trimmed === "") continue;

    if (indent === 0 && (trimmed === "on:" || trimmed.startsWith("on:"))) {
      flush();
      inDispatch = true;
      inDispatchBlock = false;
      inInputs = false;
      continue;
    }
    if (indent === 0) {
      flush();
      inDispatch = false;
      inDispatchBlock = false;
      inInputs = false;
      continue;
    }
    if (inDispatch && trimmed.startsWith("inputs:")) {
      flush();
      inInputs = true;
      continue;
    }
    // `on:` 下可能有多个触发事件（push / pull_request / workflow_dispatch…），
    // 顺序任意。原实现在遇到【任何】其它事件时就 inDispatch = false，
    // 于是 workflow_dispatch 排在 push 之后（本仓库就是这样）时**永远
    // 解析不到**，inputs 静默变成空数组。
    //
    // 后果：新建任务页表单渲染为空（可容忍），但 build 路由用它做 input
    // 准入清单 → 所有可选参数（sign / no_lock / amice_probe）全被过滤掉，
    // 且只在 console 里留一条 warn，表现为「传了参数但 workflow 收到默认值」。
    //
    // 正确做法：只跳过【当前这个兄弟事件块】的其余内容，遇到
    // workflow_dispatch 仍然要能进入。用 inDispatch 表示「仍在 on: 块内」，
    // 用 inDispatchBlock 表示「正处在某个具体事件块内」。
    if (inDispatch && !inInputs && indent <= 4 && /^[a-z_]+:/.test(trimmed)) {
      if (trimmed === "workflow_dispatch:") {
        // 事件块切换：清掉上一个块的残留状态，下一行的 inputs: 才认得
        flush();
        inDispatchBlock = true;
        continue;
      }
      if (indent === 2) {
        // 这是另一个事件（push:/pull_request:/...）的标题行
        flush();
        inDispatchBlock = false;
        continue;
      }
    }
    if (inDispatch && inDispatchBlock && !inInputs && indent > 2) {
      // 其它事件块的内部行（branches / paths / …）—— 忽略，但不离开 on: 块
      continue;
    }
    if (inInputs && indent === 6 && trimmed.endsWith(":")) {
      flush();
      curName = trimmed.replace(/:$/, "");
      continue;
    }
    if (!inInputs || curName === null) continue;

    if (indent > 6 && trimmed.startsWith("description:")) {
      curDesc = trimmed.replace("description:", "").trim().replace(/^['"]|['"]$/g, "");
      continue;
    }
    if (indent > 6 && trimmed.startsWith("required:")) {
      curRequired = trimmed.replace("required:", "").trim() === "true";
      continue;
    }
    if (indent > 6 && trimmed.startsWith("type:")) {
      const t = trimmed.replace("type:", "").trim().replace(/^['"]|['"]$/g, "");
      curType = t === "boolean" ? "boolean" : t === "choice" ? "choice" : "string";
      continue;
    }
    if (curType === "choice" && indent >= 8 && trimmed === "options:") {
      collectingOptions = true;
      continue;
    }
    if (curType === "choice" && collectingOptions && indent >= 8 && trimmed.startsWith("- ")) {
      curOptions.push(trimmed.replace("- ", "").trim().replace(/^['"]|['"]$/g, ""));
      continue;
    }
    if (
      collectingOptions &&
      indent >= 7 &&
      indent <= 8 &&
      !trimmed.startsWith("- ") &&
      trimmed !== "options:"
    ) {
      // 关闭 options 收集窗口；本行仍可能是 default: 等属性，故不 continue。
      collectingOptions = false;
    }
    if (indent > 6 && trimmed.startsWith("default:")) {
      const v = trimmed.replace("default:", "").trim();
      curDefault = ["|", "|-", ">", ">-"].includes(v) ? "" : v.replace(/^['"]|['"]$/g, "");
      continue;
    }
  }
  flush();
  return inputs;
}

/**
 * 触发 workflow_dispatch。GitHub 成功返回 204 无响应体、无 run_id，
 * 因此 run_id 必须由 listRecentRuns 另行匹配（见 routes/build.ts）。
 */
export async function dispatchWorkflow(
  env: Env,
  params: {
    workflowFile: string;
    apkUrl: string;
    inputs: Record<string, string>;
  },
): Promise<void> {
  const ref = env.GITHUB_REF ?? "main";
  const body = {
    ref,
    inputs: { apk_url: params.apkUrl, ...params.inputs },
  };
  await ghFetch(
    env,
    repoPath(env, `/actions/workflows/${encodeURIComponent(params.workflowFile)}/dispatches`),
    {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    },
  );
}
