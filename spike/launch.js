// 작업실 켜기: 이미 떠 있으면 화면만 열고, 아니면 창 없이 켠 뒤 답할 때 화면을 연다.
// 에셋 서버는 작업실(server.js)이 켤 때 함께 켠다.
const http = require("node:http"), path = require("node:path"), fs = require("node:fs");
const { spawn } = require("node:child_process");

const PORT = Number(process.env.SPIKE_PORT) || 4870;
const URL = `http://127.0.0.1:${PORT}`;
const LOG = path.join(__dirname, "data", "workroom.log");

async function launch({ probe, startServer, open, waitMs = 30000, pollMs = 300 }) {
  if (await probe()) { open(); return { started: false, ok: true }; }
  startServer();
  for (const end = Date.now() + waitMs; Date.now() < end;) {
    await new Promise(r => setTimeout(r, pollMs));
    if (await probe()) { open(); return { started: true, ok: true }; }
  }
  return { started: true, ok: false };
}

// 어떤 답이든 오면 떠 있는 것으로 본다(옛 판에는 새 API가 없을 수 있다).
const probe = () => new Promise(resolve => {
  const req = http.get(URL + "/", res => { res.resume(); resolve(true); });
  req.setTimeout(1000, () => { req.destroy(); resolve(false); });
  req.on("error", () => resolve(false));
});

function startServer() {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  const fd = fs.openSync(LOG, "a");
  spawn(process.execPath, [path.join(__dirname, "server.js")], {
    cwd: path.join(__dirname, ".."), detached: true, windowsHide: true, stdio: ["ignore", fd, fd],
  }).unref();
}

const open = () => spawn("cmd", ["/c", "start", "", URL], { detached: true, windowsHide: true, stdio: "ignore" }).unref();

if (require.main === module) {
  launch({ probe, startServer, open }).then(r => {
    if (r.ok) return;
    // 창 없이 실행되므로 실패는 알림 창으로 알린다.
    const msg = `작업실이 30초 안에 켜지지 않았어요.\n기록: ${LOG}`;
    spawn("powershell", ["-NoProfile", "-Command", "Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show($env:MSG, '작업실')"],
      { windowsHide: true, stdio: "ignore", env: { ...process.env, MSG: msg } }).on("exit", () => process.exit(1));
  });
}

module.exports = { launch, LOG };
