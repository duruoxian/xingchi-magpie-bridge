// 百轮守护：星驰按「会话内模型回复轮数」计数，满 100 轮回
// 400 "当前会话模型已回复 100 轮"。这里在桥里提前把老历史折叠成结构化摘要，
// 让请求永远到不了 100 轮，同时保留系统提示、原始任务、最近的完整工具链。
//
// 摘要逻辑移植自 q80480305/xingchi-turn-guard（MIT），改为在桥的
// Responses 请求体上工作：提取目标/计划/用户指令/改动文件/子代理结论/
// 工具命令记录，并用固定步长锚点保证前缀稳定、prompt cache 能命中。
//
// 折叠不再销毁原文：每次折叠都会把被折掉的原始条目（含工具输出、reasoning）
// 落盘成 JSONL，摘要里留文件路径，模型需要旧细节时可以直接用 shell 回读。
import fs from "node:fs";
import path from "node:path";

const MODEL_TYPES = new Set([
  "reasoning",
  "function_call",
  "custom_tool_call",
  "web_search_call",
  "tool_search_call",
  "local_shell_call",
  "image_generation_call",
  "mcp_call",
  "computer_call",
  "code_interpreter_call",
  "file_search_call",
]);

const CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "tool_search_call",
  "local_shell_call",
  "mcp_call",
  "computer_call",
]);

const OUTPUT_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "tool_search_output",
  "local_shell_call_output",
  "mcp_call_output",
  "computer_call_output",
]);

export const DEFAULTS = {
  enabled: true,
  maxTurns: 85,
  keepRecentTurns: 30,
  maxDigestChars: 18000,
  // 折叠原文的落盘目录；留空表示不落盘（纯内存折叠，测试用）
  dumpDir: "",
};

function isModelItem(it) {
  if (!it || typeof it !== "object") return false;
  if (typeof it.type === "string" && MODEL_TYPES.has(it.type)) return true;
  if ((it.type === "message" || it.type === undefined) && it.role === "assistant") return true;
  return false;
}

function isOutputItem(it) {
  return !!it && typeof it === "object" && typeof it.type === "string" && OUTPUT_TYPES.has(it.type);
}

function isCallItem(it) {
  return !!it && typeof it === "object" && typeof it.type === "string" && CALL_TYPES.has(it.type);
}

/**
 * 星驰说的「轮」= 一次模型回复。一次回复在 Responses 里是连续的一段模型条目
 * （reasoning + message + function_call），所以按「连续段」计数，不按条目数。
 */
export function countTurns(input) {
  if (!Array.isArray(input)) return 0;
  let n = 0;
  let prev = false;
  for (const it of input) {
    const cur = isModelItem(it);
    if (cur && !prev) n++;
    prev = cur;
  }
  return n;
}

function cleanInlineText(s, maxLen) {
  if (typeof s !== "string" || s.length === 0) return "";
  if (s.startsWith("data:image/") || s.startsWith("data:application/")) return "[binary-data]";
  let out = s;
  for (const tag of ["environment_context", "system-reminder", "codex_apps_client_time_context"]) {
    if (out.indexOf(`<${tag}>`) >= 0) {
      out = out.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, "g"), "");
    }
  }
  out = out.trim();
  if (!out) return "";
  if (maxLen && out.length > maxLen) {
    const head = Math.floor(maxLen * 0.72);
    const tail = Math.max(80, maxLen - head - 24);
    return out.slice(0, head) + " ...[略]... " + out.slice(out.length - tail);
  }
  return out;
}

function extractPartsText(content, maxLen) {
  if (typeof content === "string") return cleanInlineText(content, maxLen);
  if (!Array.isArray(content)) return "";
  const chunks = [];
  let images = 0;
  for (const p of content) {
    if (!p || typeof p !== "object") continue;
    if (p.type === "input_image" || p.type === "image" || p.type === "image_url") {
      images++;
      continue;
    }
    if (typeof p.text === "string" && !p.thought) {
      const t = cleanInlineText(p.text, maxLen);
      if (t) chunks.push(t);
    }
  }
  if (images > 0) chunks.push(`[附带 ${images} 张图片]`);
  const joined = chunks.join("\n").trim();
  return maxLen ? cleanInlineText(joined, maxLen) : joined;
}

function extractPatchPaths(patchText, touched) {
  if (typeof patchText !== "string" || !patchText) return;
  for (const line of patchText.split("\n")) {
    if (line.startsWith("*** Add File: ")) touched.set(line.slice(14).trim(), "新增");
    else if (line.startsWith("*** Update File: ")) {
      const f = line.slice(17).trim();
      if (!touched.has(f)) touched.set(f, "修改");
    } else if (line.startsWith("*** Delete File: ")) touched.set(line.slice(17).trim(), "删除");
    else if (line.startsWith("*** Move to: ")) touched.set(line.slice(13).trim(), "重命名");
  }
}

function safeJsonParse(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 200000) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function summarizeToolOutput(rawOutput) {
  let text = "";
  if (typeof rawOutput === "string") text = rawOutput;
  else if (Array.isArray(rawOutput)) text = extractPartsText(rawOutput, 400);
  else if (rawOutput && typeof rawOutput === "object" && typeof rawOutput.output === "string") text = rawOutput.output;
  if (!text) return "";
  let exit = /Process exited with code (\d+)/.exec(text) || /"exit_code"\s*:\s*(\d+)/.exec(text);
  const exitTag = exit ? `exit=${exit[1]}` : "";
  const idx = text.indexOf("Output:\n");
  const body = idx >= 0 ? text.slice(idx + 8) : text;
  const snippet = cleanInlineText(body.replace(/\s+/g, " "), 160);
  if (exitTag && snippet) return `${exitTag} | ${snippet}`;
  return exitTag || snippet;
}

/**
 * 把被折叠掉的原始条目落盘，返回 { file, bytes, items } 或 null。
 * 目的：折叠只影响「模型这次能直接看到什么」，原始记录不销毁，
 * 摘要里给出路径，模型需要细节时可以自己读回来。
 */
function dumpFolded(folded, meta, dir) {
  if (!dir || !Array.isArray(folded) || folded.length === 0) return null;
  let payload;
  try {
    payload = folded.map((it) => JSON.stringify(it)).join("\n") + "\n";
  } catch {
    return null;
  }
  const bytes = Buffer.byteLength(payload, "utf-8");
  if (bytes > 64 * 1024 * 1024) return null; // 单次超过 64MB 就不落盘，避免撑爆磁盘
  try {
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = path.join(dir, `folded-e${meta.epoch}-${stamp}`);
    let file = `${base}.jsonl`;
    for (let i = 1; ; i++) {
      try {
        fs.writeFileSync(file, payload, { flag: "wx" });
        break;
      } catch (err) {
        if (err.code !== "EEXIST" || i > 20) throw err;
        file = `${base}-${i}.jsonl`;
      }
    }
    // 只留最近 20 份，避免长期运行把磁盘堆满
    try {
      // 不同线程的 epoch 不能比较。按文件名中的 UTC 时间排序，给本次原文留一个位置。
      const current = path.basename(file);
      const others = fs.readdirSync(dir)
        .filter((name) => name !== current)
        .map((name) => /^folded-e\d+-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?\.jsonl$/.exec(name))
        .filter(Boolean)
        .sort((a, b) => b[1].localeCompare(a[1]) || Number(b[2] || 0) - Number(a[2] || 0));
      for (const [name] of others.slice(19)) {
        try {
          fs.unlinkSync(path.join(dir, name));
        } catch {}
      }
    } catch {}
    return { file, bytes, items: folded.length };
  } catch {
    return null;
  }
}

function buildDigest(folded, meta, maxChars) {
  const userSteers = [];
  const subagentReports = [];
  const checkpoints = [];
  const commandLogs = [];
  const touched = new Map();
  const outputByCallId = new Map();
  let latestPlan = "";
  let latestGoal = "";

  for (const it of folded) {
    if (isOutputItem(it) && typeof it.call_id === "string") {
      outputByCallId.set(it.call_id, summarizeToolOutput(it.output ?? it.content));
    }
  }

  for (const it of folded) {
    if (!it || typeof it !== "object") continue;
    const t = it.type;

    if ((t === "message" || t === undefined) && it.role === "user") {
      const txt = extractPartsText(it.content, 1200);
      if (txt) userSteers.push(txt);
      continue;
    }
    if (t === "agent_message") {
      const txt = extractPartsText(it.content, 900);
      if (txt) subagentReports.push(`[${typeof it.author === "string" ? it.author : "subagent"}] ${txt}`);
      continue;
    }
    if ((t === "message" || t === undefined) && it.role === "assistant") {
      const txt = extractPartsText(it.content, 700);
      if (txt) checkpoints.push(txt);
      continue;
    }
    if (t === "reasoning" && Array.isArray(it.summary)) {
      const s = it.summary
        .map((x) => (x && typeof x.text === "string" ? cleanInlineText(x.text, 350) : ""))
        .filter(Boolean)
        .join(" ");
      if (s && checkpoints.length < 40) checkpoints.push(`[思考摘要] ${s}`);
      continue;
    }
    if (t === "custom_tool_call") {
      const name = typeof it.name === "string" ? it.name : "custom_tool";
      const input = typeof it.input === "string" ? it.input : "";
      if (name === "apply_patch") extractPatchPaths(input, touched);
      const res = typeof it.call_id === "string" ? outputByCallId.get(it.call_id) || "" : "";
      commandLogs.push(`${name}${res ? " -> " + res : ""}`);
      continue;
    }
    if (t === "function_call") {
      const name = typeof it.name === "string" ? it.name : "tool";
      const args = typeof it.arguments === "string" ? it.arguments : "";
      const parsed = safeJsonParse(args);
      if (name === "apply_patch") {
        extractPatchPaths(args, touched);
        if (parsed && typeof parsed.input === "string") extractPatchPaths(parsed.input, touched);
      } else if (name === "update_plan" && parsed && Array.isArray(parsed.plan)) {
        latestPlan = parsed.plan
          .map((p) => `- [${p && p.status ? p.status : "pending"}] ${p && p.step ? p.step : ""}`)
          .join("\n");
      } else if ((name === "create_goal" || name === "update_goal") && args) {
        latestGoal = cleanInlineText(args, 500);
      } else if (name === "exec_command") {
        const cmd = parsed && typeof parsed.cmd === "string" ? cleanInlineText(parsed.cmd.replace(/\s+/g, " "), 180) : cleanInlineText(args, 140);
        const res = typeof it.call_id === "string" ? outputByCallId.get(it.call_id) || "" : "";
        commandLogs.push(`exec: ${cmd}${res ? " => " + res : ""}`);
        continue;
      }
      const res = typeof it.call_id === "string" ? outputByCallId.get(it.call_id) || "" : "";
      commandLogs.push(`${name}(${cleanInlineText(args.replace(/\s+/g, " "), 110)})${res ? " => " + res : ""}`);
    }
  }

  const opening = `<turn-guard epoch="${meta.epoch}" folded_turns="1..${meta.cutTurns}" kept_turns="${meta.keptTurns}">\n`;
  const sections = [];
  sections.push(
    opening +
      `另一个模型此前已经推进了 ${meta.cutTurns} 轮。上游有 100 轮上限，为不打断任务，` +
      `这些轮次被折叠成下面这份交接摘要，紧随其后的 ${meta.keptTurns} 轮保持完整。\n` +
      `【上下文锚点压缩摘要（第 ${meta.epoch} 段）】`
  );
  if (latestGoal) sections.push(`## 目标状态 (Goal)\n${latestGoal}`);
  if (latestPlan) sections.push(`## 最新执行计划 (Plan)\n${latestPlan}`);
  if (userSteers.length) {
    sections.push(`## 用户历史指令与中途纠偏（共 ${userSteers.length} 条）\n` + userSteers.map((u, i) => `${i + 1}. ${u}`).join("\n"));
  }
  if (touched.size) {
    const lines = [];
    touched.forEach((act, file) => lines.push(`- [${act}] ${file}`));
    sections.push(`## 已变更文件清单（共 ${lines.length} 个，无需重复修改）\n` + lines.slice(-80).join("\n"));
  }
  if (subagentReports.length) {
    sections.push(`## 子代理关键结论（最近 ${Math.min(12, subagentReports.length)}/${subagentReports.length} 条）\n` + subagentReports.slice(-12).join("\n---\n"));
  }
  if (checkpoints.length) {
    const picked = checkpoints.length <= 16 ? checkpoints : checkpoints.slice(0, 4).concat(["…（中间进展已合并）…"], checkpoints.slice(-12));
    sections.push("## 阶段性进展与判断记录\n" + picked.map((x) => `- ${x}`).join("\n"));
  }
  if (commandLogs.length) {
    const recent = commandLogs.slice(-25);
    sections.push(`## 关键工具与命令执行记录（最近 ${recent.length}/${commandLogs.length} 次）\n` + recent.map((x) => `- ${x}`).join("\n"));
  }
  const footer = "\n\n## 续跑要求\n" +
    "请直接基于上述摘要与紧随其后的最近完整上下文无缝继续当前任务；已完成的部分不要重做，" +
    "不要向用户提及本次网关自动压缩。\n</turn-guard>";
  const available = maxChars - footer.length;
  if (available < opening.length) return null;

  // 先给完整路径留空间，极小预算下不输出残缺的文件名。
  const link = meta.dump ? `\n\n## 已折叠原文（JSONL）\n${meta.dump.file}` : "";
  const suffix = opening.length + link.length <= available ? link : "";
  return sections.join("\n\n").slice(0, available - suffix.length) + suffix + footer;
}

/**
 * 折叠超限历史。返回 { body, totalTurns, keptTurns, epoch, cutTurns } 或 null。
 */
export function compactResponses(body, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!opts.enabled || !body || !Array.isArray(body.input) || body.input.length === 0) return null;

  const input = body.input;

  // 切成「非模型前缀」+ 若干「模型轮次（含其后的工具输出）」
  let firstModelIdx = -1;
  const turns = [];
  let i = 0;
  while (i < input.length) {
    if (!isModelItem(input[i])) {
      i++;
      continue;
    }
    if (firstModelIdx < 0) firstModelIdx = i;
    while (i < input.length && isModelItem(input[i])) i++;
    let afterToolsEnd = i - 1;
    let j = i;
    while (j < input.length && !isModelItem(input[j])) {
      if (isOutputItem(input[j])) afterToolsEnd = j;
      j++;
    }
    turns.push({ afterToolsEnd });
    i = j;
  }

  const totalTurns = turns.length;
  if (firstModelIdx < 0 || totalTurns <= opts.maxTurns) return null;

  // 固定步长锚点：每段切掉同样多轮，前缀保持稳定，prompt cache 更容易命中
  const stride = Math.max(5, opts.maxTurns - opts.keepRecentTurns);
  const epoch = Math.ceil((totalTurns - opts.maxTurns) / stride);
  const cutTurns = Math.max(1, Math.min(totalTurns - 1, epoch * stride));
  const rawCutIdx = turns[cutTurns - 1].afterToolsEnd + 1;

  // 被折叠的工具调用，其输出不能留在尾部（否则上游会报孤立 output）
  const foldedCallIds = new Set();
  for (let k = firstModelIdx; k < rawCutIdx; k++) {
    const it = input[k];
    if (isCallItem(it) && typeof it.call_id === "string") foldedCallIds.add(it.call_id);
  }

  const folded = input.slice(firstModelIdx, rawCutIdx);
  const keptTail = [];
  for (let k = rawCutIdx; k < input.length; k++) {
    const it = input[k];
    if (isOutputItem(it) && typeof it.call_id === "string" && foldedCallIds.has(it.call_id)) {
      folded.push(it);
      continue;
    }
    keptTail.push(it);
  }

  const preservedInstructions = folded.filter((it) => it?.role === "system" || it?.role === "developer");
  const keptTurns = totalTurns - cutTurns;
  const dump = dumpFolded(folded, { epoch, cutTurns }, opts.dumpDir);
  const digest = buildDigest(folded, { epoch, cutTurns, totalTurns, keptTurns, dump }, opts.maxDigestChars);
  if (digest === null) return null;
  const digestItem = { type: "message", role: "user", content: [{ type: "input_text", text: digest }] };

  const next = { ...body, input: input.slice(0, firstModelIdx).concat(preservedInstructions, [digestItem], keptTail) };
  if (typeof next.prompt_cache_key === "string" && next.prompt_cache_key) {
    next.prompt_cache_key = `${next.prompt_cache_key}-tg${epoch}`;
  }

  return { body: next, totalTurns, keptTurns, epoch, cutTurns, dump };
}
