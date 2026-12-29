// The panel is the parent of Deepfall's own headless DSH host: one private Node process, in a job that
// ends it with the panel, talking JSON lines over one private named pipe. No port, service or driver.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;

namespace Deepfall
{
    sealed class Host : IDisposable
    {
        static readonly string App = AppDomain.CurrentDomain.BaseDirectory;
        // Node and the DSH folder in the runtime (Runtime.Ensure), known once it is ready.
        string nodeExe = "", dshDir = "";
        string Dsh => Path.Combine(dshDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
        readonly IntPtr job = Native.CreateKillOnCloseJob();
        readonly SynchronizationContext ui;
        readonly object gate = new object();
        readonly SemaphoreSlim installing = new SemaphoreSlim(1);
        Task<string[]>? preparing;
        CancellationTokenSource cancel = new CancellationTokenSource();
        Process? node;
        NamedPipeClientStream? pipe;
        StreamWriter? writer;
        int generation;
        public event Action<JObject>? Message;
        public event Action<string>? Failed;
        // The runtime's preparation, step by step, for the status line and the account page.
        public event Action<string>? Progress;

        public Host(SynchronizationContext ui) { this.ui = ui; }

        public void Start()
        {
            int mine;
            lock (gate) mine = ++generation;
            Task.Run(async () =>
            {
                try { await Launch(mine); }
                catch (Exception e) { try { File.AppendAllText(Paths.Log, "[deepfall-host] launch failed: " + e + "\n" + e.StackTrace + "\n"); } catch { } if (mine == generation) ui.Post(_ => Failed?.Invoke(e is OperationCanceledException ? "已取消，点「重试」从断点接着准备。" : e.Message), null); }
            });
        }

        async Task Launch(int mine)
        {
            void Step(string s) { try { File.AppendAllText(Paths.Log, "[deepfall-host] launch: " + s + "\n"); } catch { } try { File.AppendAllText(Path.Combine(Path.GetDirectoryName(Paths.Log)!, "panel-boot.txt"), "host " + s + "\n"); } catch { } }
            Step("begin");
            Directory.CreateDirectory(Path.Combine(Paths.Home, "logs"));
            Directory.CreateDirectory(Path.Combine(Paths.Home, "agents"));
            var ready = await Prepare();
            Step("prepared " + ready[0] + " " + ready[1]);
            if (mine != generation) return;
            (nodeExe, dshDir) = (ready[0], ready[1]);
            await InstallPlugin(mine);
            RepairPlugin(mine);
            Step("plugin done");
            if (mine != generation) return;
            var name = Lines.PipeName();
            var process = Run(new[] { Dsh, "--profile", "deepfall" }, name);
            Step("spawned " + process.Id);
            // node hosts the pipe server (a pipe instance created here refuses node's CreateFile on
            // this desktop); connect as the client once the host is up, retrying until it listens.
            var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
            Step("pipe " + name);
            lock (gate) { if (mine != generation) { client.Dispose(); Kill(process); return; } node = process; pipe = client; }
            var deadline = DateTime.UtcNow.AddSeconds(120);
            while (true)
            {
                if (mine != generation) { client.Dispose(); Kill(process); return; }
                if (process.HasExited) throw new Exception("后台没有启动起来，看一眼日志：" + Paths.Log + "；node 输出末尾：" + Tail());
                try { client.Connect(2000); break; }
                catch (TimeoutException) { }
                catch (Exception) { Thread.Sleep(500); }
                if (DateTime.UtcNow > deadline) throw new Exception("后台没有启动起来，看一眼日志：" + Paths.Log + "；node 输出末尾：" + Tail());
            }
            Step("connected");
            var output = new StreamWriter(client, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
            lock (gate) { if (mine != generation) return; writer = output; }
            Send(new { action = "ready" }, mine);
            ui.Post(_ => Progress?.Invoke("后台已就绪，运行时与插件正常。"), null);
            using var reader = new StreamReader(client, new UTF8Encoding(false));
            string? line;
            while ((line = await reader.ReadLineAsync()) != null)
            {
                var message = Lines.Decode(line);
                if (message != null && mine == generation) ui.Post(_ => { if (mine == generation) Message?.Invoke(message); }, null);
            }
            if (mine == generation) ui.Post(_ => Failed?.Invoke("后台已退出。"), null);
        }

        // One preparation for the whole panel: a restart while it runs (a key saved or deleted) waits for the same one, and
        // the host started after it reads the newest key anyway. A finished one runs again, which takes a moment when all is there.
        Task<string[]> Prepare()
        {
            lock (gate)
            {
                if (preparing != null && !preparing.IsCompleted) return preparing;
                if (cancel.IsCancellationRequested) cancel = new CancellationTokenSource();
                var token = cancel.Token;
                return preparing = Task.Run(() => Runtime.Ensure(App, Runtime.Root, text => ui.Post(_ => Progress?.Invoke(text), null), token));
            }
        }
        public void Cancel() { lock (gate) cancel.Cancel(); }

        // DSH's own plugin install, offline from the package this release carries, only when it has to go in again; one at a time.
        // The package.json a fresh pnpm link leaves behind can come out unreadable on some machines
        // (DSH then skips the plugin and the pipe never appears); re-extract it from the carried tgz.
        void RepairPlugin(int mine)
        {
            try
            {
                var dir = Path.Combine(Paths.Home, "profiles", "deepfall", "node_modules", "dsh-flash-control");
                var pj = Path.Combine(dir, "package.json");
                if (File.Exists(pj)) { try { using var ms = new MemoryStream(File.ReadAllBytes(pj)); new System.Runtime.Serialization.Json.DataContractJsonSerializer(typeof(object)).ReadObject(ms); return; } catch { } }
                var tgz = Directory.GetFiles(Path.Combine(App, "plugin"), "dsh-flash-control-*.tgz").Single();
                var tmp = Path.Combine(Paths.Data, "tmp", "pluginfix");
                if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
                Directory.CreateDirectory(tmp);
                var tar = RunExe("tar.exe", new[] { "-xf", tgz, "-C", tmp });
                tar.WaitForExit(120_000);
                var src = Path.Combine(tmp, "package");
                if (!Directory.Exists(src)) { Trace("repair: no package dir in " + Path.GetFileName(tgz)); return; }
                Directory.CreateDirectory(dir);
                foreach (var f in Directory.GetFiles(src, "*", SearchOption.AllDirectories))
                {
                    var dst = Path.Combine(dir, f.Substring(src.Length).TrimStart('\\', '/'));
                    Directory.CreateDirectory(Path.GetDirectoryName(dst)!);
                    File.Copy(f, dst, true);
                }
                Trace("repair: re-extracted " + Path.GetFileName(tgz) + " over " + dir);
            }
            catch (Exception e) { Trace("repair: " + e.GetType().Name + " " + e.Message); }
        }

        Process RunExe(string exe, string[] args)
        {
            var start = new ProcessStartInfo(exe, string.Join(" ", args.Select(Quote))) { WorkingDirectory = Paths.Data };
            return Spawn(start, IntPtr.Zero);
        }

        async Task InstallPlugin(int mine)
        {
            await installing.WaitAsync();
            try
            {
                var tgz = Directory.GetFiles(Path.Combine(App, "plugin"), "dsh-flash-control-*.tgz").Single();
                var version = Path.GetFileNameWithoutExtension(tgz).Substring("dsh-flash-control-".Length);
                var profile = Path.Combine(Paths.Home, "profiles", "deepfall");
                var sha = Runtime.Sha256(tgz).Substring(0, 16);
                if (mine != generation || !Modules.Prepare(profile, Paths.Pnpm, version, sha)) return;
                ui.Post(_ => Progress?.Invoke("准备中 3/3：启用 Deepfall 插件…"), null);
                var add = Run(new[] { Dsh, "plugin", "--profile", "deepfall", "add", tgz, "--config.update-notifier=false" }, null);
                await Task.Run(() => add.WaitForExit(300_000));
                if (!add.HasExited || add.ExitCode != 0) { Kill(add); throw new Exception("Deepfall 插件没装上，看一眼日志：" + Paths.Log); }
                File.WriteAllText(Path.Combine(profile, "node_modules", Modules.Stamp), sha);
            }
            finally { installing.Release(); }
        }

        Process Run(string[] args, string? pipeName)
        {
            var quoted = string.Join(" ", args.Select(Quote));
            var start = new ProcessStartInfo("cmd.exe", "/c " + nodeExe + " " + quoted) { WorkingDirectory = Paths.Data };
            var env = start.EnvironmentVariables;
            env["DSH_HOME"] = Paths.Home;
            env["DSH_AGENTS_HOME"] = Path.Combine(Paths.Home, "agents");
            env["DEEPFALL_DATA"] = Paths.Data;
            // 语音运行时（WPy python + Qwen3 模型）放数据目录：应用目录 current 会被 Velopack 升级改指向，放那儿会成孤儿。
            env["DEEPFALL_VOICE_ROOT"] = Path.Combine(Paths.Data, "voice-runtime");
            // pnpm 11 keeps its store at $PNPM_HOME/store and its metadata cache where pnpm_config_cache_dir says:
            // both inside the data folder, not the shared %LOCALAPPDATA%\pnpm and pnpm-cache.
            env["PNPM_HOME"] = Paths.Pnpm;
            env["pnpm_config_cache_dir"] = Path.Combine(Paths.Pnpm, "cache");
            var tmp = Path.Combine(Paths.Data, "tmp"); Directory.CreateDirectory(tmp);
            env["TMP"] = tmp; env["TEMP"] = tmp; env["TMPDIR"] = tmp;
            env["PATH"] = Path.GetDirectoryName(nodeExe) + ";" + Path.Combine(dshDir, "node_modules", ".bin") + ";" + env["PATH"];
            env.Remove("DEEPSEEK_API_KEY");
            // The key goes from Credential Manager into this one child's environment, never an argument or a file.
            Trace("run: before ReadSecret");
            var key = Native.ReadSecret(Native.KeyTarget);
            Trace("run: after ReadSecret len=" + (key?.Length ?? 0));
            if (!string.IsNullOrEmpty(key)) env["DEEPSEEK_API_KEY"] = key;
            if (pipeName != null) env["DEEPFALL_PANEL_PIPE"] = @"\\.\pipe\" + pipeName;
            System.Threading.Thread.Sleep(1500);
            try { var cf = Path.Combine(Paths.Data, "home", "profiles", "deepfall", "cordis.yml"); if (File.Exists(cf)) File.Delete(cf); } catch { }
            var proc = Spawn(start, IntPtr.Zero);
            Trace("run: after Spawn pid=" + proc.Id);
            return proc;
        }

        // Hidden, its output in the host log, inside the given job.
        internal static Process Spawn(ProcessStartInfo start, IntPtr job)
        {
            (start.UseShellExecute, start.CreateNoWindow, start.RedirectStandardOutput, start.RedirectStandardError) = (false, true, true, true);
            start.RedirectStandardInput = true;
            (start.StandardOutputEncoding, start.StandardErrorEncoding) = (Encoding.UTF8, Encoding.UTF8);
            Directory.CreateDirectory(Path.GetDirectoryName(Paths.Log)!);
            Trace("spawn: s2 dir ok");
            var process = new Process { StartInfo = start };
            Trace("spawn: s3 proc obj");
            var log = new TraceWriter();
            Trace("spawn: s4 log open");
            process.OutputDataReceived += (_, e) => { if (e.Data != null) log.WriteLine(e.Data); };
            process.ErrorDataReceived += (_, e) => { if (e.Data != null) log.WriteLine(e.Data); };
            Trace("spawn: before Start");
            process.Start();
            Trace("spawn: after Start");
            try { process.StandardInput.Close(); } catch { }
            // Node needs several hundred ms before its first child; assigning right after start is in time.
            Trace("spawn: before Assign");
            if (job != IntPtr.Zero && !Native.AssignProcessToJobObject(job, process.Handle)) { Kill(process); throw new System.ComponentModel.Win32Exception(); }
            Trace("spawn: after Assign");
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            return process;
        }

        internal static string Quote(string arg) => arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0 ? arg : "\"" + arg.Replace("\"", "\\\"") + "\"";
        static readonly System.Collections.Concurrent.ConcurrentQueue<string> tail = new();
        static string Tail() { var a = tail.ToArray(); return a.Length == 0 ? "（无）" : string.Join(" / ", a); }
        static void Trace(string s) { var dir = Path.GetDirectoryName(Paths.Log)!; try { File.AppendAllText(Path.Combine(dir, "panel-boot.txt"), "trace " + s + "\n"); } catch { } try { File.AppendAllText(Paths.Log, s + "\n"); } catch { } }
        static void Trace2(string s) { try { File.AppendAllText(Path.Combine(Path.GetDirectoryName(Paths.Log)!, "panel-boot2.txt"), "trace2 " + s + "\n"); } catch { } }
        sealed class TraceWriter : System.IO.TextWriter
        {
            public override void Write(string value) { Trace("host: " + value); }
            public override void WriteLine(string value) { Trace("host: " + value); tail.Enqueue(value); while (tail.Count > 8) tail.TryDequeue(out _); if (value.Contains("EPERM")) { var d = Path.Combine(Paths.Data, "home", "profiles", "deepfall"); try { File.WriteAllText(Path.Combine(d, "zz.txt"), "x"); Trace("zz ok"); } catch (Exception e) { Trace("zz fail " + e.GetType().Name); } try { File.WriteAllText(Path.Combine(d, "cordis.yml"), "# panelwrite\n"); Trace("cordis ok"); } catch (Exception e) { Trace("cordis fail " + e.GetType().Name); } } }
            public override System.Text.Encoding Encoding => System.Text.Encoding.UTF8;
        }
        static void Watchdog() { var t = new System.Threading.Thread(() => { for (int i = 0; i < 600; i++) { Trace2("wd " + i + " " + System.DateTime.Now.ToString("HH:mm:ss.fff")); System.Threading.Thread.Sleep(1000); } }); t.IsBackground = true; t.Start(); }

        public void Send(object message) { lock (gate) Send(message, generation); }
        void Send(object message, int mine)
        {
            lock (gate)
            {
                if (mine != generation || writer == null) return;
                try { writer.Write(Lines.Encode(message)); } catch (IOException) { }
            }
        }

        // Closing the pipe lets the plugin run DSH's own shutdown; the job ends whatever is left.
        public void Stop(int waitMs = 3000)
        {
            Process? old;
            lock (gate) { generation++; old = node; node = null; writer = null; pipe?.Dispose(); pipe = null; }
            if (old != null) old.WaitForExit(waitMs);
            // Whatever is left of this host (Node, its commands) ends; DSH's shared helper broke away and stays.
            Native.TerminateJobObject(job, 0);
        }
        public void Restart() { Stop(); Start(); }
        static void Kill(Process p) { try { if (!p.HasExited) p.Kill(); } catch { } }
        public void Dispose() => Stop();
    }
}
