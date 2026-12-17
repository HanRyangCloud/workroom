using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;

// 작업실 시험판: 연결 서버(spike\server.js)를 켜고, Edge 앱 창(주소창 없는 창)으로 연다.
// 서버는 창이 닫힌 뒤 90초쯤 지나면 스스로 끝난다.
static class Program {
  const string Url = "http://127.0.0.1:4870/";

  static bool Up() {
    try {
      var r = (HttpWebRequest)WebRequest.Create(Url + "api/ping");
      r.Timeout = 800;
      using (r.GetResponse()) return true;
    } catch { return false; }
  }

  [STAThread]
  static void Main() {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string server = Path.Combine(dir, "spike", "server.js");
    if (!File.Exists(server) || !File.Exists(Path.Combine(dir, "prototype", "index.html"))) {
      MessageBox.Show("필요한 파일을 찾지 못했어요.\n이 실행 파일 옆에 spike\\server.js 와 prototype\\index.html 이 있어야 해요.\n\n찾은 위치: " + dir, "작업실", MessageBoxButtons.OK, MessageBoxIcon.Warning);
      return;
    }
    if (!Up()) {
      try {
        Process.Start(new ProcessStartInfo("node", "\"" + server + "\"") { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = dir });
      } catch (Exception e) {
        MessageBox.Show("Node.js를 실행하지 못했어요. Node.js가 설치되어 있어야 해요.\n\n" + e.Message, "작업실", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return;
      }
      for (int i = 0; i < 40 && !Up(); i++) Thread.Sleep(250);
      if (!Up()) {
        MessageBox.Show("연결 서버가 켜지지 않았어요. 4870 포트를 다른 프로그램이 쓰고 있는지 확인해 주세요.", "작업실", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return;
      }
    }
    string[] edges = {
      Environment.ExpandEnvironmentVariables(@"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
      Environment.ExpandEnvironmentVariables(@"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe")
    };
    foreach (string e in edges) {
      if (File.Exists(e)) {
        Process.Start(new ProcessStartInfo(e, "--app=" + Url + " --window-size=1440,900") { UseShellExecute = false });
        return;
      }
    }
    Process.Start(new ProcessStartInfo(Url) { UseShellExecute = true });
  }
}
