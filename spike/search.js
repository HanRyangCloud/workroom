// 세션 기록 전체 글 찾기. 기록은 합쳐서 수 GB라(그림이 든 줄이 크다) 매번 훑지 않고,
// 사용자·Claude의 글만 뽑은 작은 색인을 spike/data/search/에 둔다. 기록이 늘어난 부분만 이어 읽는다.
// 같은 훑기에서 세션 통계(모델, 맥락 크기, 출력 토큰, 도구 횟수, 고친 파일)도 모은다.
// 기록 파일(~/.claude/projects)은 읽기만 한다.
const fs = require("fs"), path = require("path"), os = require("os");
const { createHash } = require("node:crypto");

const HOME = process.env.WORKROOM_HOME || os.homedir();
const DATA = process.env.WORKROOM_DATA || path.join(__dirname, "data");
const PROJECTS = path.join(HOME, ".claude", "projects");
const CODEX = path.join(HOME, ".codex", "sessions");
const DIR = path.join(DATA, "search");
const TASK_TEMP = path.join(process.env.WORKROOM_HOME ? path.join(HOME, "tmp") : os.tmpdir(), "claude");
const CHUNK = 16 * 1024 * 1024, MAX_LINE = 400 * 1024, MAX_TEXT = 4000, VERSION = 14;
const EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const newStats = () => ({ model: "", ctx: 0, out: 0, tools: {}, files: {}, pending: {}, commits: [], t0: 0, t1: 0, turns: 0, lastId: "", days: {}, models: {} });
const fresh = () => ({ v: VERSION, off: 0, title: "", first: "", cwds: [], msgs: [], st: newStats() });

const mem = new Map(); // 색인 파일 이름 -> 색인
let building = null;   // 지금 돌고 있는 갱신 (한 번에 하나만)

const idxName = (dir, id) => dir + "__" + id + ".json";

function loadIdx(name) {
  if (mem.has(name)) return mem.get(name);
  let x = null; try { x = JSON.parse(fs.readFileSync(path.join(DIR, name), "utf8")); } catch {}
  if (!x) x = fresh();
  else if (x.v !== VERSION) x = { ...fresh(), ...x, v: x.v, st: { ...newStats(), ...x.st, models: x.v >= 7 ? x.st?.models || {} : {} } };
  mem.set(name, x);
  return x;
}

// 기록 한 파일에서 아직 안 읽은 부분을 읽어 줄마다 onLine(d, lineAt, cwds)를 부르고 색인을 저장한다
const scanning = new Map();
function scanLines(file, name, onLine) {
  if (scanning.has(name)) return scanning.get(name);
  const task = scanFile(file, name, onLine).catch(e => {
    mem.delete(name);
    throw e;
  }).finally(() => scanning.delete(name));
  scanning.set(name, task);
  return task;
}

async function scanFile(file, name, onLine) {
  const st = await fs.promises.stat(file);
  if (!st.isFile()) throw Error("Expected a JSONL file");
  const x = loadIdx(name);
  const codex = name.startsWith("codex__");
  if (x.v !== VERSION || st.size < x.off || (codex && !x.codexItems)) {
    Object.assign(x, fresh());
    if (codex) x.codexItems = {};
  }
  else if (st.size === x.off) return false;
  const fh = await fs.promises.open(file, "r");
  try {
    let pos = x.off, carry = null, skipping = false, ls = x.off; // ls: 지금 줄이 시작하는 바이트 위치
    const cwds = new Set(x.cwds);
    while (pos < st.size) {
      const buf = Buffer.alloc(Math.min(CHUNK, st.size - pos));
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) throw Error("Unexpected EOF during indexing");
      let b = buf.subarray(0, bytesRead), start = 0;
      for (;;) {
        const nl = b.indexOf(10, start);
        if (nl < 0) {
          // 줄이 다음 덩어리로 이어진다. 너무 긴 줄(그림 등)은 모으지 않고 끝까지 건너뛴다
          const rest = b.subarray(start);
          if (skipping || (carry ? carry.length : 0) + rest.length > MAX_LINE) { skipping = true; carry = null; }
          else carry = carry ? Buffer.concat([carry, rest]) : Buffer.from(rest);
          break;
        }
        let line = b.subarray(start, nl);
        start = nl + 1;
        const lineAt = ls; ls = pos + nl + 1;
        if (skipping) { skipping = false; continue; }
        if (carry) { line = Buffer.concat([carry, line]); carry = null; }
        if (line.length > MAX_LINE || !line.length) continue;
        let d; try { d = JSON.parse(line.toString("utf8")); } catch { continue; }
        onLine(x, d, lineAt, cwds);
      }
      pos += bytesRead;
    }
    // 마지막 미완성 줄은 다음에 다시 읽도록, 완성된 줄 끝까지만 읽은 것으로 친다
    x.off = st.size - (carry ? carry.length : 0);
    x.cwds = [...cwds];
  } finally { await fh.close(); }
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, name), JSON.stringify(x));
  return true;
}

const addMsg = (x, r, ts, t, lineAt, peer = false) => {
  if (r === "u" && !peer && !x.first) x.first = t.replace(/\s+/g, " ").slice(0, 40);
  const msg = [r, ts, t.slice(0, MAX_TEXT), lineAt];
  if (peer) msg.push(true); // 다른 세션의 글은 검색하되 인수인계 요청에서는 뺀다.
  x.msgs.push(msg);
};

// Claude 기록 한 파일
function updateOne(dir, id, toMsgs) {
  return scanLines(path.join(PROJECTS, dir, id + ".jsonl"), idxName(dir, id), (x, d, lineAt, cwds) => {
    if (d.type === "custom-title" && d.customTitle) x.title = d.customTitle;
    if (d.cwd) cwds.add(d.cwd);
    if (d.type === "user" && d.isCompactSummary) return;
    if (!d.isSidechain) addStats(x.st, d, lineAt, id);
    for (const m of toMsgs(d)) if (m.r === "u" || m.r === "a") addMsg(x, m.r, Date.parse(d.timestamp) || 0, m.x, lineAt, m.from !== undefined);
  });
}

const pathKey = p => p.toLowerCase().replace(/\\/g, "/");
const fileKey = (files, p) => Object.keys(files).find(k => pathKey(k) === pathKey(p)) || p;

// 수정 내역은 최근 40건만, 기간별 집계용 시각은 모두 남긴다.
function recordEdit(files, key, ts, ref) {
  const o = files[key] ||= [0, 0, []];
  // 이전 색인은 마지막 시각만 안다.
  o[3] ||= Array(o[0]).fill(o[1]);
  o[3].push(ts);
  o[0]++;
  o[1] = Math.max(o[1], ts);
  o[2].push(ref);
  if (o[2].length > 40) o[2].shift();
}

function isCommit(command) {
  if (Array.isArray(command)) {
    // git을 직접 실행한 경우 공백이 든 인자도 한 칸으로 센다.
    if (/(?:^|[\\/])git(?:\.exe)?$/i.test(command[0])) {
      let i = 1;
      while (command[i] === "-C" || command[i] === "-c") i += 2;
      return command[i] === "commit";
    }
    command = command.join(" ");
  }
  return /\bgit(?:\.exe)?(?:\s+-c\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+))*\s+commit(?=\s|$|[;&|])/i.test(command || "");
}
function recordCommits(st, output, start, end) {
  if (!end) return;
  const text = Array.isArray(output) ? output.filter(b => b.type === "text").map(b => b.text).join("\n") : output;
  if (typeof text !== "string") return;
  if (!start || start > end) start = null;
  let hashes;
  if (start) hashes = text.match(/\b[0-9a-f]{7,40}\b/gi) || [];
  else {
    const summaries = [...text.matchAll(/^\s*\[[^\]\r\n]+ ([0-9a-f]{7,40})\]/gim)].map(m => m[1]);
    hashes = summaries.length ? summaries : text.match(/\b[0-9a-f]{7,40}\b/i) || [];
  }
  for (const hash of hashes) st.commits.push([hash.toLowerCase(), start, end]);
  if (st.commits.length > 200) st.commits = st.commits.slice(-200);
}

// Codex의 구형 메시지와 item_completed를 함께 읽는다.
function updateCodex(file, id) {
  return scanLines(file, idxName("codex", id), (x, d, lineAt, cwds) => {
    const e = d.payload || {};
    if (d.type === "session_meta" && e.cwd) cwds.add(e.cwd);
    if (d.type !== "event_msg") return;
    if (e.type === "task_started") { x.codexItems = {}; return; }
    const item = e.type === "item_completed" ? e.item : null, ts = Date.parse(d.timestamp) || 0;
    if (item?.type === "CommandExecution") {
      if (item.status === "completed" && item.exit_code === 0 && isCommit(item.command)) {
        const duration = item.duration;
        const start = duration ? ts - duration.secs * 1000 - duration.nanos / 1e6 : null;
        recordCommits(x.st, item.aggregated_output, start, ts);
      }
      return;
    }
    if (item?.type === "FileChange" && item.status === "completed") {
      for (const [p, change] of Object.entries(item.changes || {})) {
        recordEdit(x.st.files, fileKey(x.st.files, p), ts, [lineAt, p]);
        const dest = change.move_path;
        if (dest && pathKey(dest) !== pathKey(p)) recordEdit(x.st.files, fileKey(x.st.files, dest), ts, [lineAt, p]);
      }
      return;
    }
    const type = item?.type || e.type;
    const r = type === "UserMessage" || type === "user_message" ? "u" :
      type === "AgentMessage" || type === "agent_message" ? "a" : "";
    if (!r) return;
    const text = item ? (item.content || []).filter(c => c.type === "text" || c.type === "Text").map(c => c.text).join("\n") : e.message;
    if (typeof text !== "string" || !text.trim()) return;
    if (r === "a" && text === "<EXTERNAL SESSION IMPORTED>") {
      x.msgs = []; x.first = ""; x.st.files = {}; x.st.commits = []; x.codexItems = {}; return;
    }
    if (/^<(environment_context|permissions instructions|collaboration_mode|user_instructions|turn_aborted|system-reminder)(?:\s|>)/.test(text)) return;
    // 한 턴에서 아직 짝이 없는 신형(+)·구형(-) 메시지 수를 다음 증분 읽기까지 유지한다.
    const key = createHash("sha256").update(r).update(text).digest("base64");
    const count = x.codexItems[key] || 0, delta = item ? 1 : -1;
    if (count + delta) x.codexItems[key] = count + delta;
    else delete x.codexItems[key];
    if (count * delta < 0) return;
    addMsg(x, r, ts, text, lineAt);
  });
}
function codexFiles(failed, dir = CODEX, out = []) {
  let names = []; try { names = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { if (e.code !== "ENOENT") failed.push({ name: dir, err: e.message }); return out; }
  for (const n of names) {
    if (n.isDirectory()) codexFiles(failed, path.join(dir, n.name), out);
    else if (n.name.endsWith(".jsonl")) { const m = n.name.match(/([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/); if (m) out.push([path.join(dir, n.name), m[1]]); }
  }
  return out;
}

// 전체 계획 이후의 advance와 1부터 시작하는 done·start를 순서대로 반영한다.
function updatePlan(st, input) {
  const list = input.items || input.todos || input.plan;
  if (Array.isArray(list)) {
    st.plan = list.map(i => ({ t: i.content || i.step, status: i.status })).filter(i => i.t);
    return;
  }
  if (!st.plan) return;
  if (input.advance) {
    const current = st.plan.find(i => i.status === "in_progress");
    if (current) current.status = "completed";
    const next = st.plan.find(i => i.status === "pending");
    if (next) next.status = "in_progress";
  }
  if (Array.isArray(input.done)) for (const n of input.done) {
    if (st.plan[n-1]) st.plan[n-1].status = "completed";
  }
  if (st.plan[input.start-1]) st.plan[input.start-1].status = "in_progress";
}

// 백그라운드 시작 안내에는 커밋 해시 대신 작업 ID와 임시 파일 경로가 들어 있다.
function backgroundResult(st, pending, b, id) {
  const text = Array.isArray(b.content) ? b.content.find(c => c.type === "text")?.text : b.content;
  if (typeof text !== "string" || !text.startsWith("Command running in background with ID:")) return false;
  const match = /^Command running in background with ID: ([\w-]+)\. Output is being written to: (.+?\.output)(?:\.|$)/.exec(text);
  if (!match || !pending.start) return true;
  const [, task, file] = match;
  const folder = path.relative(TASK_TEMP, file).split(path.sep)[0];
  if (/^[a-f0-9]{16}$/i.test(folder) && pathKey(file) === pathKey(path.join(TASK_TEMP, folder, id, "tasks", task+".output"))) {
    st.background ||= {};
    st.background["task:"+task] = { tool:b.tool_use_id, folder, start:pending.start, subject:pending.subject };
  }
  return true;
}

function finishBackground(st, text, id, ts) {
  const task = /^\s*<task-notification>\s*<task-id>([\w-]+)<\/task-id>/.exec(text)?.[1];
  const job = task && st.background["task:"+task];
  if (!job || !text.includes("<tool-use-id>"+job.tool+"</tool-use-id>")) return;
  delete st.background["task:"+task];
  if (ts < job.start || !text.includes("<status>completed</status>")) return;
  // 기록에 적힌 임의 경로는 열지 않는다. 이 세션의 작업 파일 첫 줄만 확인한다.
  const file = path.join(TASK_TEMP, job.folder, id, "tasks", task+".output");
  let fd;
  try {
    if (pathKey(fs.realpathSync(file)) !== pathKey(file) || !fs.statSync(file).isFile()) return;
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(4096);
    const line = buf.toString("utf8",0,fs.readSync(fd,buf)).split(/\r?\n/,1)[0];
    const summary = /^\[[^\]\r\n]+ ([0-9a-f]{7,40})\]/i.exec(line);
    const log = /^([0-9a-f]{7,40}) (.+)$/i.exec(line);
    const hash = summary?.[1] || (log && job.subject === log[2] && log[1]);
    if (hash) recordCommits(st, hash, job.start, ts);
  } catch { /* 임시 파일이 사라졌으면 시각만으로 추정하지 않는다. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// 기록 한 줄에서 통계를 모은다. 한 답이 여러 줄(내용 조각마다)로 남고 사용량은 줄마다 되풀이되니 답 id로 한 번만 센다.
function addStats(st, d, lineAt, id) {
  const ts = Date.parse(d.timestamp) || 0;
  if (st.background && d.type === "user" && typeof d.message?.content === "string")
    finishBackground(st, d.message.content, id, ts);
  if (ts) { if (!st.t0) st.t0 = ts; st.t1 = ts; }
  if (d.type === "user" && !d.isMeta && typeof (d.message && d.message.content) === "string") st.turns++;
  if (d.type === "user" && Array.isArray(d.message?.content)) {
    for (const b of d.message.content) {
      if (b.type !== "tool_result" || !Object.hasOwn(st.pending, b.tool_use_id)) continue;
      const pending = st.pending[b.tool_use_id];
      delete st.pending[b.tool_use_id];
      if (b.is_error) continue;
      if (pending.commit) {
        if (!backgroundResult(st, pending, b, id)) recordCommits(st, b.content, pending.start, ts);
        continue;
      }
      const [f, at, pos] = pending;
      recordEdit(st.files, f, at, [pos, b.tool_use_id]);
    }
  }
  if (d.type !== "assistant" || !d.message) return;
  const m = d.message, u = m.usage;
  if (m.model && m.model !== "<synthetic>") st.model = m.model;
  if (u && m.id !== st.lastId) {
    st.lastId = m.id;
    st.out += u.output_tokens || 0;
    // 날짜(이 PC 시간대)·모델별 합계: [답 토큰, 새로 읽은 토큰(input+cache 만들기), 캐시에서 읽은 토큰, 답 수]
    if (ts) {
      const t = new Date(ts), k = t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
      const a = st.days[k] || (st.days[k] = [0, 0, 0, 0]);
      a[0] += u.output_tokens || 0; a[1] += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0); a[2] += u.cache_read_input_tokens || 0; a[3]++;
      const models = st.models[k] ||= {};
      if (m.model && m.model !== "<synthetic>") { const b = models[m.model] ||= [0, 0]; b[0] += u.output_tokens || 0; b[1]++; }
    }
    st.ctx = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  }
  for (const b of m.content || []) {
    if (b.type !== "tool_use") continue;
    st.tools[b.name] = (st.tools[b.name] || 0) + 1;
    if (/^(?:TodoWrite|(?:.*__)?update_plan)$/.test(b.name)) updatePlan(st, b.input || {});
    const f = b.input && (b.input.file_path || b.input.notebook_path);
    if (b.name === "Bash" && b.id && isCommit(b.input?.command)) {
      const command = b.input.command;
      const pending = st.pending[b.id] = { commit: true, start: ts };
      if (b.input.run_in_background && typeof command === "string" && /\bgit log --oneline -1\b/.test(command)) {
        pending.subject = /\bcommit\b[^\n]*-F\s+-\s*<<[^\n]*\n([^\r\n]+)/.exec(command)?.[1]
          || /\bcommit\b[^\n]*?\s-m\s+["']([^"'\r\n]+)["']/.exec(command)?.[1];
      }
    }
    if (EDIT_TOOLS.has(b.name) && f && b.id) st.pending[b.id] = [f, ts, lineAt];
  }
}

// 세션 하나의 통계 (늘어난 부분만 읽고 돌려준다)
async function stats(dir, id, toMsgs) {
  await updateOne(dir, id, toMsgs);
  const st = loadIdx(idxName(dir, id)).st;
  const files = Object.entries(st.files).map(([p, [n, at]]) => ({ p, n, at })).sort((a, b) => b.at - a.at);
  return { model: st.model, ctx: st.ctx, out: st.out, tools: st.tools, t0: st.t0, t1: st.t1, turns: st.turns, files };
}

// 한 세션이 한 파일을 고친 내역: 색인에 적어 둔 줄 위치만 골라 읽는다 (기록 전체를 훑지 않는다)
async function edits(dir, id, p, toMsgs) {
  const codex = dir === "codex";
  let file;
  if (codex) {
    file = codexFiles([]).find(([, key]) => key === id)?.[0];
    if (!file) return [];
    await updateCodex(file, id);
  } else {
    file = path.join(PROJECTS, dir, id + ".jsonl");
    await updateOne(dir, id, toMsgs);
  }
  const files = loadIdx(idxName(dir, id)).st.files;
  p = fileKey(files, p);
  const o = files[p];
  if (!o) return [];
  const fh = await fs.promises.open(file, "r"), out = [];
  const cut = t => { t = String(t == null ? "" : t); return t.length > 20000 ? t.slice(0, 20000) + "\n…(잘림)" : t; };
  try {
    for (const [at, key] of o[2]) {
      const buf = Buffer.alloc(MAX_LINE);
      const { bytesRead } = await fh.read(buf, 0, MAX_LINE, at);
      const nl = buf.subarray(0, bytesRead).indexOf(10);
      let d; try { d = JSON.parse(buf.subarray(0, nl < 0 ? bytesRead : nl).toString("utf8")); } catch { continue; }
      const ts = Date.parse(d.timestamp) || 0;
      if (codex) {
        const item = d.payload?.item, change = item?.changes?.[key];
        if (item?.status !== "completed" || !change) continue;
        if (change.type === "update") out.push({ ts, tool: "patch", diff: cut(change.unified_diff), ...(change.move_path ? { move: change.move_path } : {}) });
        else if (change.type === "add") out.push({ ts, tool: "Write", old: null, neu: cut(change.content) });
        else if (change.type === "delete") out.push({ ts, tool: "delete" });
        continue;
      }
      for (const b of (d.message && d.message.content) || []) {
        if (b.type !== "tool_use" || b.id !== key || !b.input || (b.input.file_path || b.input.notebook_path) !== p) continue;
        const i = b.input;
        if (b.name === "Edit") out.push({ ts, tool: "Edit", old: cut(i.old_string), neu: cut(i.new_string), all: !!i.replace_all });
        else if (b.name === "MultiEdit") for (const e of i.edits || []) out.push({ ts, tool: "MultiEdit", old: cut(e.old_string), neu: cut(e.new_string), all: !!e.replace_all });
        else if (b.name === "Write") out.push({ ts, tool: "Write", old: null, neu: cut(i.content) });
        else if (b.name === "NotebookEdit") out.push({ ts, tool: "NotebookEdit", old: null, neu: cut(i.new_source) });
      }
    }
  } finally { await fh.close(); }
  return out;
}

// 사용량: 최근 days일의 날짜별·프로젝트별·모델별 합계 (메인 대화 기준, 하위 에이전트 기록은 빠짐)
async function usage(toMsgs, rootOf, days = 30) {
  await updateAll(toMsgs);
  const now = new Date(), keys = [];
  for (let i = days - 1; i >= 0; i--) { const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i); keys.push(t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0")); }
  const want = new Set(keys), day = Object.fromEntries(keys.map(k => [k, [0, 0, 0, 0]])), proj = {}, model = {};
  for (const [name, x] of mem) {
    const dir = name.slice(0, -5).split("__")[0];
    for (const [k, a] of Object.entries(x.st.days || {})) {
      if (!want.has(k)) continue;
      for (const [m, b] of Object.entries(x.st.models[k] || {})) {
        const o = model[m] ||= { m, out: 0, n: 0 };
        o.out += b[0]; o.n += b[1];
      }
      for (let i = 0; i < 4; i++) day[k][i] += a[i];
      const root = rootOf(dir, x.cwds) || dir, p = proj[root] || (proj[root] = { root, out: 0, read: 0, sessions: new Set() });
      p.out += a[0]; p.read += a[1] + a[2]; p.sessions.add(name);
    }
    // 모델 합계는 세션 전체 값이라 기간 안에 쓴 세션만 넣는다
  }
  return {
    days: keys.map(k => ({ d: k, out: day[k][0], fresh: day[k][1], cache: day[k][2], n: day[k][3] })),
    projects: Object.values(proj).map(p => ({ root: p.root, out: p.out, read: p.read, sessions: p.sessions.size })).sort((a, b) => b.out - a.out),
    models: Object.values(model).sort((a, b) => b.out - a.out),
  };
}

// 지워진 세션: 색인에 남은 글로 대화를 보여 준다 (메시지마다 앞 4000자까지)
function archived(dir, id) {
  const x = loadIdx(idxName(dir, id));
  return { title: x.title || x.first || "(제목 없음)", root: x.cwds[x.cwds.length - 1] || "", msgs: x.msgs.map(([r, ts, t]) => ({ r, x: t, ts })) };
}

// 대화를 마크다운으로: 기록 전체를 줄 단위로 읽는다 (그림 등 아주 긴 줄은 건너뜀)
async function exportMd(dir, id, toMsgs, withTools) {
  const file = path.join(PROJECTS, dir, id + ".jsonl"), x = loadIdx(idxName(dir, id));
  const title = x.title || x.first || id;
  const out = [`# ${title}\n`, `- 세션 id: ${id}`, `- 작업 폴더: ${x.cwds[x.cwds.length - 1] || dir}`, `- 내보낸 때: ${new Date().toLocaleString("ko-KR")}\n`];
  if (!fs.existsSync(file)) { out.push("> 원래 기록이 지워져서 색인에 남은 글(메시지마다 앞 4000자)로 만들었어요.\n"); for (const [r, , t] of x.msgs) out.push(`## ${r === "u" ? "사용자" : "Claude"}\n\n${t}\n`); return { title, md: out.join("\n") }; }
  const rl = require("readline").createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let last = "";
  for await (const line of rl) {
    if (!line || line.length > MAX_LINE) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    for (const m of toMsgs(d)) {
      if (m.r === "u") { out.push(`## 사용자${m.from ? " (" + (m.from || "다른 세션") + "에서)" : ""}\n\n${m.x}\n`); last = "u"; }
      else if (m.r === "a") { out.push(`${last === "a" ? "" : "## Claude\n\n"}${m.x}\n`); last = "a"; }
      else if (m.r === "t" && withTools) out.push(`> 도구 · ${m.x.replace(/\n/g, " ")}\n`);
    }
  }
  return { title, md: out.join("\n") };
}

// 모든 기록 파일의 색인을 최신으로 (이미 도는 중이면 그걸 기다린다)
let last = { lastAt: 0, lastMs: 0, failed: [] };
let knownSessions = new Map();
function indexStatus() {
  let codex = 0, gone = 0, msgs = 0;
  for (const [name, x] of mem) {
    if (name.startsWith("codex__")) codex++;
    if (x.gone) gone++;
    msgs += x.msgs.length;
  }
  return { building: !!building, sessions: mem.size, codex, gone, msgs, ...last };
}

function updateAll(toMsgs) {
  if (building) return building;
  building = (async () => {
    const t0 = Date.now(); let n = 0; const alive = new Set();
    const failed = [];
    function list(name) {
      try { return fs.readdirSync(name); }
      catch (e) { if (e.code !== "ENOENT") failed.push({ name, err: e.message }); return []; }
    }
    for (const dir of list(PROJECTS)) {
      for (const f of list(path.join(PROJECTS, dir))) if (f.endsWith(".jsonl")) {
        const id = f.slice(0, -6);
        alive.add(idxName(dir, id));
        try { if (await updateOne(dir, id, toMsgs)) n++; }
        catch (e) { failed.push({ name: path.join(dir, f), err: e.message }); }
      }
    }
    for (const [file, id] of codexFiles(failed)) {
      alive.add(idxName("codex", id));
      try { if (await updateCodex(file, id)) n++; }
      catch (e) { failed.push({ name: file, err: e.message }); }
    }
    // Claude Code는 오래된 기록을 지운다(기본 30일). 색인은 남겨 두어 지워진 세션의 글도 찾을 수 있게 한다.
    const kept = list(DIR).filter(f => f.endsWith(".json"));
    for (const f of kept) { const x = loadIdx(f); x.gone = !alive.has(f); }
    knownSessions = new Map(kept.map(f => [f, true]));
    for (const f of alive) knownSessions.set(f, false);
    const lastAt = Date.now();
    last = { lastAt, lastMs: lastAt - t0, failed };
    return { updated: n, ms: last.lastMs };
  })().finally(() => { building = null; });
  return building;
}

// 글 찾기: 낱말이 모두 든 메시지를 최근 순으로. 한 세션에서 최대 3개, 전체 40개.
async function search(q, toMsgs, rootOf, filter = {}) {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length || words.join("").length < 2) return { hits: [], files: [], sessions: 0 };
  await updateAll(toMsgs);
  const hits = [], files = [];
  let sessions = 0;
  const group = filter.in === undefined ? null : new Set(filter.in.split(","));
  const cutoff = filter.days > 0 ? Date.now() - filter.days * 86400000 : 0;
  function matches(src, root) {
    return (!filter.src || filter.src === src) && (!filter.root || filter.root.toLowerCase() === root.toLowerCase());
  }
  for (const [name, x] of mem) {
    const {dir, id, src} = sessionInfo(name, x);
    if (group && !group.has(dir + "|" + id)) continue;
    const root = rootOf(dir, x.cwds);
    if (!matches(src, root)) continue;
    const start = hits.length;
    let total = 0;
    for (let i = x.msgs.length - 1; i >= 0; i--) {
      const [r, ts, t, off] = x.msgs[i], low = t.toLowerCase();
      if ((filter.role && filter.role !== r) || (cutoff && ts < cutoff)) continue;
      if (!words.every(w => low.includes(w))) continue;
      total++;
      if (total > 3) continue;
      const at = low.indexOf(words[0]), from = Math.max(0, at - 40);
      hits.push({ dir, id, src, r, ts, off, gone: !!x.gone, title: x.title || x.first || "(제목 없음)", root,
        snip: (from ? "…" : "") + t.slice(from, at + 100).replace(/\s+/g, " ") + (at + 100 < t.length ? "…" : "") });
    }
    if (total) sessions++;
    for (let i = start; i < hits.length; i++) hits[i].total = total;
    if (filter.role === "u") continue;
    for (const [p, [n, at]] of Object.entries(x.st.files)) {
      if (cutoff && at < cutoff) continue;
      const low = pathKey(p);
      if (words.every(w => low.includes(pathKey(w)))) files.push({ dir, id, src, p, n, at, title: x.title || x.first || "(제목 없음)", root });
    }
  }
  hits.sort((a, b) => b.ts - a.ts);
  files.sort((a, b) => b.at - a.at);
  return { hits: hits.slice(0, 40), files: files.slice(0, 20), sessions };
}

function sessionInfo(name, x) {
  const split = name.lastIndexOf("__"), dir = name.slice(0, split), id = name.slice(split + 2, -5);
  return { src: dir === "codex" ? "codex" : "claude", dir, id, title: x.title || x.first || "(제목 없음)", gone: !!x.gone };
}

async function lookup(items, toMsgs, rootOf, openSessions) {
  if (!items.length) return { items: [] };
  await updateAll(toMsgs);
  const open = openSessions();
  return { items: items.map(({dir,id}) => {
    const name = idxName(dir,id), src = dir === "codex" ? "codex" : "claude";
    const exists = knownSessions.has(name), gone = knownSessions.get(name) === true;
    const x = exists && mem.get(name);
    let last = x?.st?.t1 || 0;
    if (x) {
      for (const [,ts] of x.msgs) last = Math.max(last, ts || 0);
      for (const [,at] of Object.values(x.st.files)) last = Math.max(last, at || 0);
      for (const commit of x.st.commits || []) last = Math.max(last, commit.at(-1) || 0);
    }
    return { dir, id, exists, gone, src, title: x ? sessionInfo(name,x).title : "",
      root: x ? rootOf(dir,x.cwds) : "", last, open: exists && !gone && src === "claude" && open.has(id) };
  }) };
}

async function linkChanges(changes, root, since, toMsgs, rootOf) {
  if (!changes.length) return;
  await updateAll(toMsgs);
  const targets = new Map(), folders = new Map();
  for (const change of changes) {
    const key = pathKey(path.resolve(root, change.path));
    if (change.path.endsWith("/")) folders.set(key + "/", change);
    else targets.set(key, change);
    if (change.from) targets.set(pathKey(path.resolve(root, change.from)), change);
  }
  for (const [name, x] of mem) {
    const session = sessionInfo(name, x), cwd = rootOf(session.dir, x.cwds), hits = new Map();
    for (const [p, [, at]] of Object.entries(x.st.files)) {
      if (at <= since || (!cwd && !path.isAbsolute(p))) continue;
      const key = pathKey(path.resolve(cwd, p));
      let change = targets.get(key);
      if (!change) {
        for (const [prefix, folder] of folders) if (key.startsWith(prefix)) { change = folder; break; }
      }
      if (change) hits.set(change, Math.max(at, hits.get(change) || 0));
    }
    for (const [change, at] of hits) change.sessions.push({ ...session, at });
  }
  for (const change of changes) change.sessions = change.sessions.sort((a, b) => b.at - a.at).slice(0, 3);
}

function assignMakers(commits) {
  const prefixes = new Map(), closest = new Map();
  for (const commit of commits) {
    commit.madeBy = null;
    const prefix = commit.hash.slice(0, 7);
    if (!prefixes.has(prefix)) prefixes.set(prefix, []);
    prefixes.get(prefix).push(commit);
  }
  for (const [name, x] of mem) {
    for (const [hash, ts, finish] of x.st.commits) {
      // v8·v9 보관 색인의 [hash, ts]에는 종료 시각만 있다.
      const start = finish == null ? null : ts, end = finish ?? ts;
      const earliest = start ? Math.floor(start / 1000) * 1000 - 2000 : end - 600000;
      const latest = end + (start ? 2000 : 600000);
      for (const commit of prefixes.get(hash.slice(0, 7)) || []) {
        if (commit.at < earliest || commit.at > latest) continue;
        const distance = Math.abs(end - commit.at);
        if (distance >= (closest.get(commit) ?? Infinity) || !commit.hash.startsWith(hash)) continue;
        closest.set(commit, distance);
        commit.madeBy = sessionInfo(name, x);
      }
    }
  }
}

async function linkCommits(commits, root, toMsgs, rootOf) {
  await updateAll(toMsgs);
  assignMakers(commits);
  const byFile = new Map();
  for (const commit of commits) {
    for (const file of commit.files) {
      const key = pathKey(path.resolve(root, file));
      if (!byFile.has(key)) byFile.set(key, []);
      byFile.get(key).push(commit);
    }
  }
  for (const [name, x] of mem) {
    const session = sessionInfo(name, x), cwd = rootOf(session.dir, x.cwds), hits = new Map();
    for (const [p, [, at, , times]] of Object.entries(x.st.files)) {
      if (!cwd && !path.isAbsolute(p)) continue;
      const key = pathKey(path.resolve(cwd, p));
      for (const commit of byFile.get(key) || []) {
        if (!(times || [at]).some(t => t >= commit.at - 3 * 3600000 && t <= commit.at)) continue;
        if (!hits.has(commit)) hits.set(commit, new Set());
        hits.get(commit).add(key);
      }
    }
    for (const [commit, files] of hits) {
      commit.sessions.push({ ...session, n: files.size });
    }
  }
  for (const commit of commits) {
    const maker = commit.madeBy;
    commit.sessions = commit.sessions.filter(s => !maker || s.dir !== maker.dir || s.id !== maker.id)
      .sort((a, b) => b.n - a.n).slice(0, 3);
  }
}

async function coedits(root, days, toMsgs, rootOf) {
  await updateAll(toMsgs);
  const now = Date.now(), from = now - days * 86400000, paths = new Map();
  for (const [name, x] of mem) {
    const session = sessionInfo(name, x), cwd = rootOf(session.dir, x.cwds);
    if (!cwd || pathKey(path.resolve(cwd)) !== pathKey(path.resolve(root))) continue;
    for (const [p, [count, at, , times]] of Object.entries(x.st.files)) {
      const rel = path.relative(root, path.resolve(cwd, p)).replace(/\\/g, "/");
      if (!rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) continue;
      const key = pathKey(rel);
      for (const ts of times || [at]) {
        if (!ts || ts < from || ts > now) continue;
        if (!paths.has(key)) paths.set(key, { p: rel, events: [] });
        paths.get(key).events.push({ session, p, ts, n: times ? 1 : count });
      }
    }
  }
  const files = [];
  for (const { p, events } of paths.values()) {
    if (!events.some(e => e.session.src !== events[0].session.src)) continue;
    const edits = [];
    for (const { session, p, ts, n } of events.sort((a,b) => a.ts - b.ts)) {
      const prev = edits.at(-1);
      if (prev && prev.dir === session.dir && prev.id === session.id) {
        prev.at = ts;
        prev.n += n;
      } else edits.push({ ...session, p, first: ts, at: ts, n });
    }
    files.push({ p, last: edits.at(-1).at, edits });
  }
  return { files: files.sort((a,b) => b.last - a.last).slice(0,30) };
}

async function activity(root, days, toMsgs, rootOf, since = null, commits = []) {
  await updateAll(toMsgs);
  const now = Date.now(), from = now - days * 86400000, sessions = [];
  const inRange = ts => ts > 0 && ts >= from && ts <= now;
  const isNew = ts => since !== null && ts > since && ts <= now;
  const made = new Map();
  if (commits.length) {
    assignMakers(commits);
    for (const c of commits) if (c.madeBy && isNew(c.at)) {
      const key = idxName(c.madeBy.dir, c.madeBy.id);
      if (!made.has(key)) made.set(key, []);
      made.get(key).push(c);
    }
  }
  for (const [name, x] of mem) {
    const session = sessionInfo(name, x);
    if (pathKey(rootOf(session.dir, x.cwds)) !== pathKey(root)) continue;
    let first = Infinity, last = 0, u = 0, a = 0;
    let newU = 0, newA = 0;
    const recent = new Map(), own = made.get(name) || [];
    function include(ts) {
      first = Math.min(first, ts);
      last = Math.max(last, ts);
    }
    for (const [role, ts] of x.msgs) {
      if (inRange(ts)) {
        if (since === null) include(ts);
        if (role === "u") u++; else a++;
      }
      if (isNew(ts)) {
        include(ts);
        if (role === "u") newU++; else newA++;
      }
    }
    if (since === null && !last) continue;
    for (const c of own) include(c.at);
    const paths = new Map();
    for (const [p, [count, at, , times]] of Object.entries(x.st.files)) {
      if (since !== null && at > since) {
        const relative = path.relative(root, path.resolve(root, p)).replace(/\\/g, "/");
        const key = pathKey(relative);
        for (const ts of times || [at]) if (isNew(ts)) {
          include(ts);
          if (!recent.has(key) || recent.get(key).ts < ts) recent.set(key, { relative, ts });
        }
      }
      const n = times ? times.filter(inRange).length : inRange(at) ? count : 0;
      if (!n) continue;
      const key = pathKey(p), file = paths.get(key) || { p, n: 0 };
      file.n += n;
      paths.set(key, file);
    }
    if (!last) continue;
    const row = { ...session, first, last, u, a, files: [...paths.values()] };
    if (since !== null) {
      row.newU = newU;
      row.newA = newA;
      row.newFiles = [...recent.values()].sort((a,b) => b.ts - a.ts).slice(0,10).map(f => f.relative);
      row.newCommits = own.map(c => c.short);
    }
    sessions.push(row);
  }
  sessions.sort((a, b) => b.last - a.last);
  const page = { days, from, sessions: sessions.slice(0, 30) };
  if (since !== null) {
    page.total = sessions.length;
    page.truncated = page.total > page.sessions.length;
  }
  return page;
}

async function fileHistory(p, toMsgs, rootOf) {
  await updateAll(toMsgs);
  const key = pathKey(p), items = [];
  for (const [name, x] of mem) {
    let n = 0, at = 0;
    for (const [file, [count, time]] of Object.entries(x.st.files)) {
      if (pathKey(file) !== key) continue;
      n += count;
      at = Math.max(at, time);
    }
    if (!n) continue;
    const split = name.lastIndexOf("__"), dir = name.slice(0, split), id = name.slice(split + 2, -5);
    items.push({ src: dir === "codex" ? "codex" : "claude", dir, id,
      title: x.title || x.first || "(제목 없음)", root: rootOf(dir, x.cwds), n, at, gone: !!x.gone });
  }
  items.sort((a, b) => b.at - a.at);
  return { p, items: items.slice(0, 50) };
}

function madeBySession(log, dir, id) {
  if (log.length) assignMakers(log);
  return log.filter(c => c.madeBy?.dir === dir && c.madeBy.id === id).sort((a,b) => b.at - a.at);
}

async function sessionCommits(dir, id, toMsgs, rootOf, readGit) {
  await updateAll(toMsgs);
  const name = idxName(dir, id), x = mem.get(name);
  if (!knownSessions.has(name) || !x) return null;
  const root = rootOf(dir, x.cwds);
  if (!root || !x.st.commits.length) return { commits: [] };
  const { log } = await readGit(root, x.st.commits, 0);
  return { root, commits: madeBySession(log, dir, id) };
}

const internalText = /^\s*<(environment_context|permissions instructions|collaboration_mode|user_instructions|turn_aborted|system-reminder|task-notification|command-[\w-]+|local-command-[\w-]+)(?:\s|>)/;

async function outline(dir, id, toMsgs) {
  await updateAll(toMsgs);
  const name = idxName(dir,id), x = mem.get(name);
  if (!knownSessions.has(name) || !x) return null;
  const items = [];
  // mi는 필터링 전 /api/archive의 메시지 번호다. 같은 요청도 차례별로 남긴다.
  for (const [mi, [role, at, text, off, peer]] of x.msgs.entries()) {
    if (role !== "u" || peer || !text.trim() || internalText.test(text)) continue;
    items.push({ n: items.length+1, at, text: text.slice(0,160), off: off ?? null, mi });
  }
  return { items };
}

async function requests(root, q, toMsgs, rootOf) {
  await updateAll(toMsgs);
  const words = (q || "").toLowerCase().split(/\s+/).filter(Boolean);
  const latest = new Map(), key = pathKey(root);
  for (const [name,x] of mem) {
    const session = sessionInfo(name,x);
    if (pathKey(rootOf(session.dir,x.cwds)) !== key) continue;
    for (const [role, at, text, , peer] of x.msgs) {
      if (role !== "u" || peer || !text.trim() || internalText.test(text)) continue;
      if (words.length) {
        const lower = text.toLowerCase();
        if (!words.every(w => lower.includes(w))) continue;
      }
      if (latest.has(text) && latest.get(text).at >= at) continue;
      // 기존 색인은 정확히 4000자인 글과 잘린 글을 구별하지 못한다.
      latest.set(text, { ...session, at, text, truncated: text.length >= MAX_TEXT });
    }
  }
  return { items: [...latest.values()].sort((a,b) => b.at - a.at).slice(0,20) };
}

async function replies(root, days, toMsgs, rootOf) {
  await updateAll(toMsgs);
  const now = Date.now(), from = now - days * 86400000, items = [];
  for (const [name,x] of mem) {
    const session = sessionInfo(name,x), cwd = rootOf(session.dir,x.cwds);
    if (pathKey(cwd) !== pathKey(root)) continue;
    let answer;
    for (let i = x.msgs.length-1; i >= 0; i--) {
      const [role, at, text, off, peer] = x.msgs[i];
      if (peer) break;
      if (!text.trim() || internalText.test(text)) continue;
      if (role === "u") {
        if (answer) items.push({ ...session, root: cwd, ask: text.slice(0,160), ...answer });
        break;
      }
      if (role === "a" && !answer) {
        if (!at || at < from || at > now) break;
        answer = { reply: text.slice(0,500), at, off: off ?? null };
      }
    }
  }
  return { items: items.sort((a,b) => b.at - a.at).slice(0,10) };
}

async function handoff(dir, id, root, toMsgs, readGit) {
  await updateAll(toMsgs);
  const x = mem.get(idxName(dir, id));
  if (!x) return null;
  const asks = [];
  let first = "", last = "";
  for (const [role, , text, , peer] of x.msgs) {
    if (peer) continue;
    if (!text.trim() || internalText.test(text)) continue;
    if (role === "u") {
      if (!first) first = text.slice(0, 1500);
      asks.push(text.slice(0, 800));
      if (asks.length > 3) asks.shift();
    } else if (role === "a") last = text.slice(0, 3000);
  }
  const paths = new Map();
  for (const [name, [n, at]] of Object.entries(x.st.files)) {
    const absolute = path.resolve(root, name), rel = path.relative(root, absolute);
    const p = path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep) ? absolute : rel.replace(/\\/g, "/");
    const key = pathKey(absolute), prev = paths.get(key);
    paths.set(key, { p, n: n + (prev?.n || 0), at: Math.max(at, prev?.at || 0) });
  }
  const files = [...paths.values()].sort((a,b) => b.at - a.at).slice(0,30);
  const { log, changes, since } = await readGit(root, x.st.commits, paths.size);
  const commits = madeBySession(log, dir, id).slice(0,10).map(({ short, subject, at }) => ({ short, subject, at }));
  const pending = changes.filter(c => [c.path, c.from].some(p => p && paths.get(pathKey(path.resolve(root,p)))?.at > since))
    .map(({ path, status }) => ({ path, status }));
  const plan = x.st.plan?.length ? { items: x.st.plan.map(({t,status}) => ({ t, done: status === "completed" })) } : null;
  return { title: x.title || first.replace(/\s+/g," ").slice(0,40) || "(제목 없음)",
    src: dir === "codex" ? "codex" : "claude", first, asks, last, files, commits, pending, plan };
}

module.exports = { search, updateAll, stats, edits, usage, archived, exportMd, indexStatus, fileHistory, activity, coedits, linkCommits, linkChanges, handoff, lookup, sessionCommits, replies, requests, outline };
