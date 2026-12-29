// The floating panel, a glass capsule like the Mac's (charcoal in the dark theme, frosted white in the light one):
// the whale, one to four lines of input with history, then voice, stop, settings and fold. Status and the reply open
// below it in the same card. The capsule's round ends and soft shadow need a transparent window; it is small, so
// drawing it costs little. Its colours are the theme's resources (Look), so a theme switch repaints it in place.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Win32;
using System.Windows.Controls.Primitives;
using System.Windows.Media.Effects;
using System.Windows.Shapes;
using Newtonsoft.Json.Linq;
using Ui = Wpf.Ui.Controls;

namespace Deepfall
{
    sealed class PanelWindow : Window
    {
        readonly EventWaitHandle showSignal;
        readonly Prefs prefs = Prefs.Load();
        readonly Host host;
        readonly Hotkey hotkey = new Hotkey();
        readonly TextBlock status = new TextBlock { FontSize = 13, TextWrapping = TextWrapping.Wrap, LineHeight = 20 };
        readonly TextBlock hint = new TextBlock { FontSize = 14.5, IsHitTestVisible = false, VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis };
        readonly Ellipse dot = new Ellipse { Width = 8, Height = 8, Margin = new Thickness(1, 6, 10, 0), VerticalAlignment = VerticalAlignment.Top };
        readonly DropShadowEffect glow = new DropShadowEffect { ShadowDepth = 0, BlurRadius = 10, Opacity = 0.9 };
        // The theme's own text box template stays out: a bare caret and text on the capsule.
        readonly TextBox input = new TextBox { Style = new Style(typeof(TextBox)), MinLines = 1, MaxLines = 4, TextWrapping = TextWrapping.Wrap, AcceptsReturn = true, FontSize = 14.5,
            Padding = new Thickness(0), Background = Brushes.Transparent, BorderThickness = new Thickness(0),
            VerticalAlignment = VerticalAlignment.Center, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, SelectionBrush = new SolidColorBrush(Look.Accent) };
        readonly TextBox reply = new TextBox { Style = new Style(typeof(TextBox)), IsReadOnly = true, TextWrapping = TextWrapping.Wrap, FontSize = 14.5, Background = Brushes.Transparent,
            BorderThickness = new Thickness(0), Padding = new Thickness(0), MaxHeight = 260, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            Visibility = Visibility.Collapsed, Margin = new Thickness(0, 8, 0, 0), SelectionBrush = new SolidColorBrush(Look.Accent) };
        readonly StackPanel more = new StackPanel { Margin = new Thickness(4, 0, 10, 14), Visibility = Visibility.Collapsed };
        readonly DockPanel statusRow = new DockPanel { Margin = new Thickness(0, 10, 0, 0) };
        readonly Ui.Button mic, conv, stop, speaker;
        // The host's speech plays through here; a new voice input or stop flushes it.
        readonly Speaker tts = new Speaker();
        int speakId = -1;
        // The card with its shadow margin, scaled whole by the panel's size (#618): WPF lays text and icons out again at that size.
        readonly Grid shell = new Grid();
        string breath = "";
        bool warned;
        Tray? tray;
        Settings? settings;
        Voice? voice;
        readonly Queue<byte[]> heard = new Queue<byte[]>();
        string? pending, notice;
        int pendingBytes, browsing = -1;
        // The host's view: phase, detail, the step's target app, and a handoff to the user's own input.
        string phase = "off", detail = "随时开始";
        string? target, yieldId;
        int yields;
        bool speech, waiting, hostUp;
        // The voice panel's state from the host: the switch, the chosen voice, and the roster.
        public bool VoiceOn = true;
        public string VoiceCurrent = "";
        public JArray VoiceList = new JArray();
        // The embedded voice service's live state, pushed by the host as "svc".
        public bool SvcRunning, SvcTts, SvcAsr;
        public int SvcRestarts;
        public string? SvcError;
        // 胶囊报错行带着报错时的模型配置快照；配置一变（切换来源/改地址）就清掉旧报错，
        // 免得设置页显示"已连接"、胶囊还挂着上一条错误。
        bool replyWarn;
        string? errCfg;
        string ModelSnapshot() => ModelSource + "|" + ModelUrl + "|" + ModelCurrent;
        public bool SvcRestarting;
        public string SvcDl = "";
        public string ModelSource = "official";
        public JArray ModelList = new JArray();
        public string ModelUrl = "";
        public string ModelCurrent = "";
        public bool ModelHasKey;
        uint lastInput;
        double lastActivity;
        IntPtr previous;
        readonly Stopwatch clock = Stopwatch.StartNew();
        public JObject State = new JObject();
        public JArray Blocked = new JArray();
        public bool Animations = true;
        // The runtime's preparation or a failure to start, until the host answers: shown with cancel and retry on the account page.
        public string? Prep;
        bool Working => phase == "active" || phase == "stopping" || phase == "blocked" || yieldId != null;
        // The pet, when the look is not the capsule; a line sent with no answer yet; whether the panel had nothing to show.
        Mascot? pet;
        bool submitted, wasEmpty = true, wasWorking;
        // The window being worked in, while the heartbeat knows it (#586 targetBounds), for the pet to keep out of its way.
        Native.Rect? spot;
        readonly HashSet<string> unreadable = new HashSet<string>();
        readonly DispatcherTimer finished = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
        // While a task runs: its step and start, and a once-a-second redraw of the time in the input's hint; stopped when idle.
        readonly DispatcherTimer tick = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        int steps;
        double? started;

        public PanelWindow(EventWaitHandle showSignal)
        {
            this.showSignal = showSignal;
            host = new Host(SynchronizationContext.Current!);
            Title = "Deepfall";
            SizeToContent = SizeToContent.Height;
            WindowStyle = WindowStyle.None; AllowsTransparency = true; Background = Brushes.Transparent; ResizeMode = ResizeMode.NoResize; Topmost = true; ShowInTaskbar = false;
            FontFamily = Look.Font;
            TextOptions.SetTextFormattingMode(this, TextFormattingMode.Ideal);
            Look.Use(status, TextBlock.ForegroundProperty, Look.Dim);
            Look.Use(hint, TextBlock.ForegroundProperty, Look.Quiet);
            Look.Use(Look.Use(input, Control.ForegroundProperty, Look.Text), TextBoxBase.CaretBrushProperty, Look.Listen);
            Look.Use(reply, Control.ForegroundProperty, Look.Text);
            mic = Look.Round(Ui.SymbolRegular.Mic24, "语音（按住说话，松开发送；" + prefs.Hotkey + " 同）", () => { });
            // Push-to-talk: hold the mic (or the configured hotkey) to listen, release to send what was said.
            mic.PreviewMouseLeftButtonDown += (_, e) => { mic.CaptureMouse(); e.Handled = true; VoiceDown(); };
            mic.PreviewMouseLeftButtonUp += (_, e) => { mic.ReleaseMouseCapture(); e.Handled = true; VoiceUp(); };
            conv = Look.Round(Ui.SymbolRegular.Headset24, "语音交流（点一下开始连续听，停顿自动发送；再点一下停止）", ToggleConv);
            stop = Look.Round(Ui.SymbolRegular.RecordStop24, "停止当前任务", StopTask);
            speaker = Look.Round(Ui.SymbolRegular.Speaker024, "语音播报", ToggleSpeak);
            // One row: whale, name, input (its hint behind it when empty), then the buttons.
            var field = new Grid { Margin = new Thickness(0, 11, 6, 11) };
            field.Children.Add(hint);
            field.Children.Add(input);
            var bar = new DockPanel { LastChildFill = true, MinHeight = 46 };
            var whale = Look.Whale(17);
            whale.Margin = new Thickness(4, 0, 10, 0);
            var name = Look.Use(new TextBlock { Text = "Deepfall", FontSize = 14.5, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 12, 0) }, TextBlock.ForegroundProperty, Look.Text);
            foreach (var e in new UIElement[] { whale, name }) { DockPanel.SetDock(e, Dock.Left); bar.Children.Add(e); }
            foreach (var b in new[] { Look.Round(Ui.SymbolRegular.ChevronUp24, "收起", Collapse), Look.Round(Ui.SymbolRegular.Settings24, "设置", FromGear), stop, speaker, mic, conv, Look.Round(Ui.SymbolRegular.Send24, "发送", () => Submit(input.Text, false)) })
            { b.VerticalAlignment = VerticalAlignment.Center; DockPanel.SetDock(b, Dock.Right); bar.Children.Add(b); }
            bar.Children.Add(field);
            // Below the capsule, in the same card: a status line with its coloured dot, then the reply.
            DockPanel.SetDock(dot, Dock.Left);
            statusRow.Children.Add(dot);
            statusRow.Children.Add(status);
            more.Children.Add(Look.Use(new Border { Height = 1 }, Border.BackgroundProperty, Look.Line));
            more.Children.Add(statusRow);
            more.Children.Add(reply);
            var root = new StackPanel();
            root.Children.Add(bar);
            root.Children.Add(more);
            // The shadow sits on its own layer behind the card, so the text never goes through the effect.
            var radius = new CornerRadius(23);
            shell.Children.Add(Look.Use(Look.Use(new Border { CornerRadius = radius }, Border.BackgroundProperty, Look.Base), UIElement.EffectProperty, Look.Shadow));
            var card = new Border { Child = root, Padding = new Thickness(12, 0, 7, 0), CornerRadius = radius, BorderThickness = new Thickness(1) };
            shell.Children.Add(Look.Use(Look.Use(card, Border.BackgroundProperty, Look.Card), Border.BorderBrushProperty, Look.Edge));
            shell.MouseLeftButtonDown += (_, e) => { if (e.ButtonState == MouseButtonState.Pressed && pet == null) DragMove(); };
            Content = shell;
            Resize();
            input.TextChanged += (_, __) => hint.Visibility = input.Text.Length == 0 ? Visibility.Visible : Visibility.Hidden;
            input.PreviewKeyDown += OnKey;
            Closing += (_, e) => { e.Cancel = true; Collapse(); };
            // Beside the pet, a card that grows or moves to another monitor's scale is placed again; one with nothing left to show goes.
            SizeChanged += (_, __) => Anchor();
            Deactivated += (_, __) => Render();
            // The first click only activates the window; put the caret in the input so Enter works right away.
            Activated += (_, __) => { if (IsVisible) input.Focus(); };
            finished.Tick += (_, __) => { finished.Stop(); if (notice == "已完成") { notice = null; Render(); } };
            tick.Tick += (_, __) => Render();
            host.Message += OnMessage;
            host.Failed += text => { hostUp = false; phase = "off"; Say(text + " 可在托盘菜单里点「重启后台」。", true); Prep = text; settings?.Prep(); };
            host.Progress += text => { Say(text); Prep = text; settings?.Prep(); };
            hotkey.Pressed += OnHotkey;
            // The low-level keyboard hook sees press and release anywhere, even with the capsule
            // hidden; the configurable hotkey only covers the press edge, so it stays as backup.
            llProc = OnKeyboard;
            llHook = Native.SetWindowsHookEx(13, llProc, Native.GetModuleHandle(null), 0);
            SourceInitialized += (_, __) => { };
            // Locking the screen pauses a running task, as on the Mac.
            SystemEvents.SessionSwitch += (_, e) => { if (e.Reason == SessionSwitchReason.SessionLock && Working) host.Send(new { action = "pause" }); };
            // Following Windows: its light or dark switch for apps arrives as a general preference change.
            SystemEvents.UserPreferenceChanged += (_, e) => { if (e.Category == UserPreferenceCategory.General) Dispatcher.BeginInvoke(new Action(ApplyTheme)); };
            new DispatcherTimer(TimeSpan.FromMilliseconds(80), DispatcherPriority.Background, (_, __) => WatchInput(), Dispatcher).Start();
            // Not while the runtime or the plugin is being prepared.
            new DispatcherTimer(TimeSpan.FromSeconds(5), DispatcherPriority.Background, (_, __) => { if (Updates.Pending && hostUp && !Working && !IsVisible) Updates.Apply(host); }, Dispatcher).Start();
        }

        public void Boot()
        {
            try { File.AppendAllText(System.IO.Path.Combine(System.IO.Path.GetDirectoryName(Paths.Log)!, "panel-boot.txt"), "boot " + DateTime.Now.ToString("HH:mm:ss") + "\n"); } catch { }
            try { File.AppendAllText(Paths.Log, "[deepfall-panel] boot " + DateTime.Now.ToString("HH:mm:ss") + "\n"); } catch { }
            tray = new Tray(this);
            Dress();
            if (!hotkey.Register(prefs.Hotkey)) Say("快捷键 " + prefs.Hotkey + " 被别的程序占用了，在设置里换一个。", true);
            ParseHotkey();
            var signal = new Thread(() => { while (true) { showSignal.WaitOne(); Dispatcher.BeginInvoke(new Action(() => Toggle(true))); } }) { IsBackground = true };
            signal.Start();
            Say("准备中…"); Prep = "准备中…";
            host.Start();
            Toggle(true);
            // Start at sign-in in the installed app as last chosen; a file from before the choice was kept takes what is set now.
            if (Autostart.Installed)
            {
                prefs.StartAtSignIn ??= !prefs.Onboarded || Autostart.On;
                if (prefs.StartAtSignIn == true && !Autostart.On) Autostart.Set(true);
            }
            // The first start: connect the account, then the shortcut.
            if (!prefs.Onboarded) { prefs.Onboarded = true; OpenSettings("account"); }
            prefs.Save();
            var later = new DispatcherTimer { Interval = TimeSpan.FromMinutes(1) };
            later.Tick += async (_, __) => { later.Interval = TimeSpan.FromHours(6); try { await Updates.Check(); } catch { } };
            later.Start();
        }

        // ---- showing and hiding ----
        public void Toggle(bool show)
        {
            if (IsVisible && !show) { Collapse(); return; }
            var front = Native.GetForegroundWindow();
            if (front != new WindowInteropHelper(this).Handle) previous = front;
            if (!IsVisible) { Show(); if (pet == null) PlaceTop(); }
            pet?.Poke(true);
            Anchor();
            Activate();
            input.Focus();
            if (hostUp) host.Send(new { action = "shown" });
        }
        // Top centre of the screen under the pointer, in that monitor's own pixels.
        void PlaceTop()
        {
            var area = Native.WorkAreaUnderPointer();
            var hwnd = new WindowInteropHelper(this).Handle;
            Native.GetWindowRect(hwnd, out var r);
            Native.SetWindowPos(hwnd, IntPtr.Zero, area.Left + (area.Right - area.Left - (r.Right - r.Left)) / 2, area.Top + (area.Bottom - area.Top) / 12, 0, 0, 0x0001 | 0x0004 | 0x0010);
        }
        void Collapse() { CancelVoice(); Hide(); }
        void OnHotkey()
        {
            // The wake key is push-to-talk too: the low-level hook sees the release; this only covers a missed press.
            if (ptt) return;
            VoiceDown();
        }

        // ---- typing ----
        void OnKey(object sender, KeyEventArgs e)
        {
            if (e.Key == Key.Escape) { Collapse(); e.Handled = true; }
            else if (e.Key == Key.Enter && !Keyboard.Modifiers.HasFlag(ModifierKeys.Shift)) { Submit(input.Text, false); e.Handled = true; }
            else if ((e.Key == Key.Up && input.GetLineIndexFromCharacterIndex(input.CaretIndex) == 0 || e.Key == Key.Down && input.GetLineIndexFromCharacterIndex(input.CaretIndex) == input.LineCount - 1)
                && prefs.History.Count > 0 && (input.Text.Length == 0 || browsing >= 0))
            {
                browsing = e.Key == Key.Up ? (browsing < 0 ? prefs.History.Count - 1 : Math.Max(0, browsing - 1)) : browsing + 1;
                if (browsing >= prefs.History.Count) { browsing = -1; input.Text = ""; } else input.Text = prefs.History[browsing];
                input.CaretIndex = input.Text.Length;
                e.Handled = true;
            }
            else if (e.Key != Key.Up && e.Key != Key.Down) browsing = -1;
        }

        void Submit(string text, bool spoken)
        {
            text = text.Trim();
            if (text.Length == 0) return;
            if (!hostUp) { Say("后台还没准备好，稍等一下再发。", true); return; }
            if (!spoken) { input.Clear(); browsing = -1; }
            prefs.History.Remove(text);
            prefs.History.Add(text);
            if (prefs.History.Count > 50) prefs.History.RemoveAt(0);
            prefs.Save();
            reply.Visibility = Visibility.Collapsed;
            submitted = true;
            host.Send(new { action = "submit", text });
            // Hand the foreground back: DSH's helper may need it, and the user's window is the default target.
            Native.AllowSetForegroundWindow(Native.AsfwAny);
            if (previous != IntPtr.Zero && voice == null) Native.SetForegroundWindow(previous);
        }
        public void StopTask() { CancelVoice(); tts.Stop(); speakId = -1; host.Send(new { action = "stop" }); }
        public void Continue() { if (yieldId != null) host.Send(new { action = "idle", id = yieldId }); }

        // ---- voice: tap once, speak, pauses send ----
        void ToggleVoice() { if (voice != null) { CancelVoice(); Render(); } else StartVoice(); }
        void ToggleConv() { if (voice != null) { CancelVoice(); Render(); } else StartVoice(); }
        bool ptt;
        int hotVk;
        ModifierKeys hotMods;
        IntPtr llHook;
        readonly Native.LowLevelKeyboardProc llProc;
        bool altDown;
        bool ctrlDown, shiftDown, winDown;
        void ParseHotkey()
        {
            hotVk = 0; hotMods = ModifierKeys.None;
            if (Hotkey.TryParse(prefs.Hotkey, out hotMods, out var k)) hotVk = KeyInterop.VirtualKeyFromKey(k);
        }
        IntPtr OnKeyboard(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                int vk = System.Runtime.InteropServices.Marshal.ReadInt32(lParam);
                int code = wParam.ToInt32();
                bool down = code == 0x100 || code == 0x104;
                bool up = code == 0x101 || code == 0x105;
                if (vk == 0x10) shiftDown = down;
                else if (vk == 0x11) altDown = down;
                else if (vk == 0x12) ctrlDown = down;
                else if (vk == 0x5B || vk == 0x5C) winDown = down;
                else if (hotVk != 0 && vk == hotVk)
                {
                    // The release edge must fire even if the modifier was let go first.
                    if (down && (hotMods & ModifierKeys.Alt) == (altDown ? ModifierKeys.Alt : ModifierKeys.None)
                        && (hotMods & ModifierKeys.Control) == (ctrlDown ? ModifierKeys.Control : ModifierKeys.None)
                        && (hotMods & ModifierKeys.Shift) == (shiftDown ? ModifierKeys.Shift : ModifierKeys.None)
                        && (hotMods & ModifierKeys.Windows) == (winDown ? ModifierKeys.Windows : ModifierKeys.None)) VoiceDown();
                    else if (up && ptt) VoiceUp();
                }
            }
            return Native.CallNextHookEx(llHook, nCode, wParam, lParam);
        }
        // 二次按下即松手：ll 钩子的 up 边偶尔丢（钩子链停顿/泵阻塞），丢了就靠再按一次收麦，
        // 否则 ptt 卡真、麦常亮且再按无反应。
        void VoiceDown() { if (ptt) { ptt = false; FinishVoice(); return; } if (!IsVisible) Toggle(true); if (voice != null) { CancelVoice(); Render(); return; } ptt = true; StartVoice(); }
        void VoiceUp() { if (!ptt) return; ptt = false; FinishVoice(); }
        // Release: cut the utterance now and close the mic; the queued audio still transcribes and sends.
        void FinishVoice()
        {
            var v = voice;
            if (v == null) return;
            v.Gate.Force();
            voice = null;
            v.Dispose();
            Render();
        }
        // The speaker button flips the host's voice switch; the host answers with a voices message.
        void ToggleSpeak() { host.Send(new { action = "voiceOn", text = VoiceOn ? "off" : "on" }); }
        void StartVoice()
        {
            if (!speech) { Say("语音还没准备好，等会儿再点麦克风。"); return; }
            tts.Stop(); speakId = -1;
            if (!Voice.HasMicrophone()) { input.Focus(); Say("没找到麦克风，直接打字跟我说吧。"); return; }
            var v = new Voice(SynchronizationContext.Current!);
            v.Gate.Utterance += audio =>
            {
                if (voice != v || !IsVisible) return;
                if (heard.Count >= 2) { CancelVoice(); Say("说得太快我没跟上，先关麦了，后面几句没做。"); return; }
                heard.Enqueue(audio);
                TranscribeNext();
            };
            v.Lost += () => { if (voice == v) { CancelVoice(); Say("耳机或麦克风断开了，我先关麦，接好再按一次快捷键。"); } };
            v.Silent += () => { if (voice == v) { CancelVoice(); Say("麦克风没有声音，我先关麦了：看看耳机开没开，或在系统声音设置里换个默认麦克风。", true); } };
            v.Changed += Render;
            v.Gate.SpeakingChanged += _ => Render();
            try { v.Start(); }
            catch (Exception e) when (e is UnauthorizedAccessException || (e as COMException)?.ErrorCode == unchecked((int)0x80070005))
            { v.Dispose(); Say("麦克风权限没开：去 设置 › 隐私和安全性 › 麦克风，打开「让桌面应用访问你的麦克风」，或者直接打字。", true); return; }
            catch { v.Dispose(); Say("麦克风打不开，先打字跟我说吧。"); return; }
            voice = v;
            notice = null;
            host.Send(new { action = "shown" });
            Render();
        }
        void TranscribeNext()
        {
            if (voice == null || pending != null || heard.Count == 0) return;
            var audio = heard.Dequeue();
            string path;
            try { path = Wav.Save(audio, Paths.Voice); } catch { CancelVoice(); Say("录音没准备好，我先关麦了。"); return; }
            pendingBytes = audio.Length;
            pending = Guid.NewGuid().ToString();
            Render();
            host.Send(new { action = "voice", text = path, id = pending });
        }
        void CancelVoice()
        {
            voice?.Dispose();
            voice = null;
            heard.Clear();
            if (pending != null) { pending = null; host.Send(new { action = "voiceCancel" }); }
        }

        // ---- the host's messages ----
        void OnMessage(JObject m)
        {
            var text = (string?)m["text"] ?? "";
            var type = (string?)m["type"];
            // A line counts as sent until the host answers it, as on the Mac.
            if (m["stopped"]?.Value<bool>() == true || type == "done" || type == "unsent" || (type == "reply" || type == "error") && text.Length > 0) submitted = false;
            else if (type == "status") submitted = m["next"]?.Value<bool>() == true || submitted && (string?)m["phase"] != "active";
            // Beside the pet, a task starting, any answer, a problem or a done receipt opens the panel without taking the keyboard.
            if (pet != null && (type == "reply" || type == "error") && text.Length > 0) Pop();
            if (type == "error" && text.Length > 0) pet?.Flash("wait");
            if (type == "done" && pet != null) { pet.Flash("done"); Pop(); finished.Stop(); finished.Start(); }
            // A task that ran and ended well cheers with its answer too, as on the Mac.
            if (type == "reply" && m["cheer"]?.Value<bool>() == true) pet?.Flash("done");
            switch (type)
            {
                case "status":
                    hostUp = true;
                    if (Prep != null) { Prep = null; settings?.Prep(); }
                    waiting = false;
                    var id = (string?)m["yieldId"];
                    if (id != yieldId) { yieldId = id; lastActivity = clock.Elapsed.TotalSeconds; }
                    phase = (string?)m["phase"] ?? phase; detail = (string?)m["detail"] ?? detail; target = (string?)m["target"] ?? target; yields = (int?)m["yields"] ?? 0;
                    if (!Working) target = null;
                    if (phase != "active") { tick.Stop(); started = null; } else if (!tick.IsEnabled) { started ??= clock.Elapsed.TotalSeconds; tick.Start(); }
                    notice = null;
                    if (pet != null && Working && !wasWorking) Pop();
                    wasWorking = Working;
                    Render();
                    break;
                case "reply": if (text.Length > 0) ShowReply(text, false); else if (m["stopped"]?.Value<bool>() == true) Say("已停下。"); break;
                case "done": Say("已完成"); break;
                // A session that never opened (no key, no account) leaves nothing running, as the Mac panel takes it.
                case "error": if (detail == "连接 DeepSeek Flash…") phase = "off"; ShowReply(text, true); errCfg = ModelSnapshot(); break;
                case "unsent": if (input.Text.Length == 0) input.Text = text; Say("这句没发出去，还在输入框里。", true); break;
                case "note": Say(m["text"]?.Value<string>() ?? ""); break;
                case "voice":
                    if ((string?)m["id"] != pending || !IsVisible) return;
                    pending = null;
                    if (m["error"]?.Value<bool>() == true) { CancelVoice(); ShowReply(text, true); return; }
                    // At least 0.8 s of speech that came back empty: say so; a cough stays quiet.
                    if (text.Length == 0) { if (pendingBytes >= 25600) Say("没听清，再说一次。"); else Render(); }
                    else { Submit(text, true); Say("已听清：" + text); }
                    TranscribeNext();
                    break;
                case "state": State = m; hostUp = true; Prep = null;
                    if (m["model"] is JObject mo) { ModelSource = (string?)mo["source"] ?? "official"; ModelUrl = (string?)mo["baseUrl"] ?? ""; ModelCurrent = (string?)mo["model"] ?? ""; ModelHasKey = mo["hasKey"]?.Value<bool>() ?? false; ModelList = mo["models"] as JArray ?? new JArray(); }
                    if (replyWarn && errCfg != null && ModelSnapshot() != errCfg) { reply.Text = ""; reply.Visibility = Visibility.Collapsed; replyWarn = false; errCfg = null; }
                    settings?.Refresh(); break;
                case "blocklist": Blocked = m["apps"] as JArray ?? new JArray(); settings?.Refresh(); break;
                case "found": settings?.Found(m["items"] as JArray ?? new JArray()); break;
                case "models": settings?.Models(m["list"] as JArray ?? new JArray()); break;
                case "animations": Animations = m["on"]?.Value<bool>() ?? true; settings?.Refresh(); break;
                case "speech": speech = m["on"]?.Value<bool>() == true; hostUp = true; Render(); break;
                case "voices":
                    VoiceOn = m["on"]?.Value<bool>() ?? true;
                    VoiceCurrent = (string?)m["voice"] ?? "";
                    VoiceList = m["list"] as JArray ?? new JArray();
                    settings?.Refresh(); Render(); break;
                case "svc":
                    SvcRunning = m["status"]?["running"]?.Value<bool>() ?? false;
                    SvcTts = m["status"]?["tts"]?.Value<bool>() ?? false;
                    SvcAsr = m["status"]?["asr"]?.Value<bool>() ?? false;
                    SvcRestarts = m["status"]?["restarts"]?.Value<int>() ?? 0;
                    SvcError = (string?)m["status"]?["lastError"];
            SvcRestarting = m["status"]?["restarting"]?.Value<bool>() ?? false;
            SvcDl = (string?)m["status"]?["dl"] ?? "";
            hostUp = true; settings?.Refresh(); break;
                case "speak":
                    var sid = m["id"]?.Value<int>() ?? -1;
                    if (m["stop"]?.Value<bool>() == true) { tts.Stop(); speakId = -1; }
                    else
                    {
                        if (sid != speakId) { tts.Reset(); speakId = sid; }
                        if ((string?)m["audio"] is string audio) tts.Feed(Convert.FromBase64String(audio));
                        if (m["done"]?.Value<bool>() == true) tts.Finish();
                    }
                    break;
                case "trace":
                    var beat = (string?)m["beat"];
                    var was = spot;
                    if (m["reset"]?.Value<bool>() == true) { spot = null; steps = 0; started = clock.Elapsed.TotalSeconds; }
                    steps = (int?)m["step"] ?? steps;
                    if (Pet.Bounds(m["targetBounds"]) is Native.Rect bounds) spot = bounds;
                    // For the pet (#586): the step's kind.
                    if ((string?)m["kind"] == "step" || m["actionKind"] != null) pet?.Step((string?)m["actionKind"]);
                    var beating = !string.IsNullOrEmpty(beat) && phase == "active";
                    if (beating) detail = beat!;
                    if (beating || !Equals(was, spot)) Render();
                    break;
                case "restart": host.Restart(); break;
            }
        }

        void Say(string text, bool warn = false) { notice = text; warned = warn; Render(); }
        void ShowReply(string text, bool warn) { reply.Text = text; replyWarn = warn; Look.Use(reply, Control.ForegroundProperty, warn ? Look.Warm : Look.Text); reply.Visibility = Visibility.Visible; Render(); }
        void Render()
        {
            if (pet != null)
            {
                var (act, urgent) = Pet.Mood(phase, yieldId != null, voice?.Gate.Speaking == true, pending != null || heard.Count > 0, submitted, Updates.Pending, voice != null);
                pet.Update(act, urgent, Working, spot);
            }
            stop.Visibility = Working ? Visibility.Visible : Visibility.Collapsed;
            Look.Use(mic, Control.ForegroundProperty, ptt ? Look.Listen : Look.Dim);
            Look.Use(conv, Control.ForegroundProperty, voice != null && !ptt ? Look.Listen : Look.Dim);
            speaker.Icon = Look.Icon(VoiceOn ? Ui.SymbolRegular.Speaker024 : Ui.SymbolRegular.SpeakerMute24, 17);
            speaker.ToolTip = VoiceOn ? (VoiceCurrent.Length > 0 ? "语音播报：" + VoiceCurrent : "语音播报") : "语音播报（已关）";
            Look.Use(speaker, Control.ForegroundProperty, VoiceOn ? Look.Text : Look.Dim);
            var listening = pending != null ? "识别中" : voice == null ? null : !voice.Ready ? "准备中…" : voice.Gate.Speaking ? "在听你说…" : "正在听";
            var aside = yieldId != null ? (yields >= 4 ? "等你忙完，在托盘点「继续任务」" : "你先忙，停手几秒我接着弄") : null;
            var busy = Working || phase == "paused";
            var t = (int)(clock.Elapsed.TotalSeconds - (started ?? 0));
            hint.Text = phase == "active" && started != null ? (steps > 0 ? "第 " + steps + " 步 · " : "") + "已用 " + (t < 60 ? t + " 秒" : t / 60 + " 分 " + (t % 60).ToString("00") + " 秒")
                : "点击打字，或按 " + prefs.Hotkey + " 说话";
            status.Text = listening ?? aside ?? notice ?? (busy ? detail : "");
            // The dot speaks the Mac's language: cyan listening, blue breathing at work, amber aside, warm on a problem.
            var warn = listening == null && aside == null && notice != null && warned;
            Look.Use(status, TextBlock.ForegroundProperty, warn ? Look.Warm : Look.Dim);
            var fill = listening != null ? (pending != null ? Look.Busy : voice!.Ready ? Look.Listen : Look.Quiet) : aside != null ? Look.Aside : warn ? Look.Warm : busy && notice == null ? Look.Busy : Look.Quiet;
            Look.Use(dot, Shape.FillProperty, fill);
            dot.Effect = fill == Look.Listen ? glow : null;
            glow.Color = Look.Of(Look.Listen);
            var mode = listening == "准备中…" ? "ready" : pending != null || (busy && listening == null && aside == null && notice == null && phase == "active") ? "busy" : voice?.Gate.Speaking == true ? "voice" : "";
            if (mode != breath) { breath = mode; Look.Breathe(dot, mode == "ready" ? 1.2 : mode == "busy" ? 0.9 : mode == "voice" ? 0.45 : 0); }
            statusRow.Visibility = status.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            more.Visibility = statusRow.Visibility == Visibility.Visible || reply.Visibility == Visibility.Visible ? Visibility.Visible : Visibility.Collapsed;
            // With the pet on screen, a panel that has just run out of things to show goes away and the pet stays alone.
            var empty = pet != null && !IsActive && input.Text.Length == 0 && voice == null && !Working && !submitted && more.Visibility == Visibility.Collapsed;
            if (empty && !wasEmpty && IsVisible) Hide();
            wasEmpty = empty;
        }

        // ---- the look: 蓝铃 by default, the capsule, or an imported skin ----
        // The capsule creates nothing and reads nothing. A skin that cannot show even its idle leaves the capsule, said once.
        void Dress()
        {
            var dir = Shelf.Folder(prefs.Appearance);
            if (pet != null && pet.Dir == dir) return;
            pet?.Dispose();
            pet = null;
            var skin = dir == null ? null : Skin.Load(dir, dir == Shelf.Builtin);
            if (dir != null && skin == null) Unreadable(dir);
            else if (skin != null)
            {
                var p = pet = new Mascot(dir!, skin, prefs.MascotPos, () => prefs.MascotAnimate, () => IsVisible, Menus.Build(this), Prefs.Zoom(Prefs.PetSizes, prefs.MascotSize));
                p.Clicked += () => Toggle(true);
                p.Moved += Anchor;
                p.Dropped += () => prefs.Save();
                p.Broken += () => { if (pet != p) return; pet = null; p.Dispose(); Unreadable(p.Dir); };
                wasEmpty = false;
            }
            // The capsule is the whole interface: coming back from the pet, the bar has to appear again.
            else { if (!IsVisible) { ShowActivated = false; Show(); } PlaceTop(); }
            Render();
        }
        // Said every time the look is (re)picked, so a retry answers instead of going silent.
        void Unreadable(string dir)
        {
            unreadable.Add(dir);
            Say(System.IO.File.Exists(System.IO.Path.Combine(dir, "skin.json"))
                ? "这个桌宠形象读不了：WebP 图集解码没起来，换一张 PNG 皮肤或修复安装。"
                : "这个桌宠形象读不了：皮肤文件夹缺 skin.json，安装包没放好。", true);
            Render();
        }
        // Beside the pet without taking the keyboard.
        void Pop()
        {
            pet!.Poke(true);
            if (!IsVisible) { ShowActivated = false; Show(); ShowActivated = true; }
            Anchor();
        }
        // The card (18 DIP inside its window, for the shadow) above or below the pet, whole on its monitor and clear of it.
        void Anchor()
        {
            if (pet == null || !IsVisible) return;
            var hwnd = new WindowInteropHelper(this).Handle;
            Native.GetWindowRect(hwnd, out var r);
            var p = pet.Target;
            var scale = VisualTreeHelper.GetDpi(this).DpiScaleX;
            var inset = (int)Math.Round(18 * Prefs.Zoom(Prefs.BarSizes, prefs.BarSize) * scale);
            var (x, y) = Pet.Anchor(r.Right - r.Left - 2 * inset, r.Bottom - r.Top - 2 * inset, p, Native.MonitorAt((p.Left + p.Right) / 2, (p.Top + p.Bottom) / 2).work,
                (int)Math.Round(4 * scale), (int)Math.Round(8 * scale));
            if (x - inset != r.Left || y - inset != r.Top) Native.SetWindowPos(hwnd, IntPtr.Zero, x - inset, y - inset, 0, 0, 0x0001 | 0x0004 | 0x0010);
        }
        public bool PetOn => prefs.Appearance != "capsule";
        public string Appearance => prefs.Appearance;
        public void SetLook(string look) { prefs.Appearance = look; prefs.Save(); Dress(); settings?.Refresh(); }
        public void ToggleLook() => SetLook(PetOn ? "capsule" : "bluebell");
        public bool Motion { get => prefs.MascotAnimate; set { prefs.MascotAnimate = value; prefs.Save(); pet?.Refresh(); } }
        // The sizes from settings (#618), at once: the pet's window, and the panel scaled whole, 520 DIP wide at standard.
        public string PetSize { get => prefs.MascotSize is string v && Prefs.PetSizes.ContainsKey(v) ? v : "standard"; set { prefs.MascotSize = value; prefs.Save(); if (pet != null) pet.Zoom = Prefs.Zoom(Prefs.PetSizes, value); } }
        public string BarSize { get => prefs.BarSize is string v && Prefs.BarSizes.ContainsKey(v) ? v : "standard"; set { prefs.BarSize = value; prefs.Save(); Resize(); } }
        void Resize()
        {
            var z = Prefs.Zoom(Prefs.BarSizes, prefs.BarSize);
            // The margin sits outside the transform, so it is scaled here with the window, as the anchor's inset is.
            (shell.LayoutTransform, shell.Margin) = (z == 1 ? Transform.Identity : new ScaleTransform(z, z), new Thickness(18 * z));
            // The capsule on screen keeps its centre, wherever it was put; beside the pet, Anchor places it again.
            var w = (520 + 2 * 18) * z;
            if (pet == null && IsVisible) Left -= (w - Width) / 2;
            Width = w;
        }
        // 看看我在忙啥 from the menu: sent as a typed line would be, leaving any draft in the box.
        public void Glance() => Submit(Pet.GlanceLine, true);
        public bool CanContinue => yieldId != null;
        public bool CanStop => Working || phase == "paused";

        // ---- yielding to the user's own keyboard and mouse ----
        // GetLastInputInfo says some input came; it counts only in the step's target app in front.
        void WatchInput()
        {
            if (!Working) { waiting = false; return; }
            var tick = Native.LastInputTick();
            var fresh = tick != lastInput;
            lastInput = tick;
            var now = clock.Elapsed.TotalSeconds;
            if (waiting || IsActive || pending != null) { if (fresh) lastActivity = now; return; }
            var mine = target == null ? (bool?)null : Target.Matches(target, FrontNames());
            if (yieldId != null)
            {
                if (fresh && mine != false) lastActivity = now;
                var quiet = 3 * (1 << Math.Max(0, Math.Min(yields, 3) - 1));
                if (yields < 4 && now - lastActivity >= quiet) { waiting = true; host.Send(new { action = "idle", id = yieldId }); }
            }
            else if (fresh && mine == true && phase == "active") { waiting = true; host.Send(new { action = "activity" }); }
        }
        static int frontPid;
        static string?[] frontNames = new string?[0];
        static string?[] FrontNames()
        {
            Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out var pid);
            if (pid == frontPid) return frontNames;
            frontPid = pid;
            try
            {
                using var p = Process.GetProcessById(pid);
                var path = p.MainModule?.FileName;
                return frontNames = new[] { p.ProcessName, p.ProcessName + ".exe", path, path == null ? null : FileVersionInfo.GetVersionInfo(path).FileDescription };
            }
            catch { return frontNames = new string?[0]; }
        }

        // ---- settings, restart, quit ----
        public void OpenSettings(string? tab)
        {
            var fresh = settings == null;
            if (settings == null) { settings = new Settings(this); settings.Closed += (_, __) => settings = null; }
            settings.Show(tab);
            if (fresh && IsVisible) settings.Below(this);
            if (hostUp) host.Send(new { action = "settings" });
        }
        // The gear: an old hint or answer folds away first, so the panel stays one capsule above the settings window.
        void FromGear()
        {
            if (!Working && voice == null) { notice = null; reply.Visibility = Visibility.Collapsed; Render(); UpdateLayout(); }
            OpenSettings(null);
        }

        // ---- the theme: follow Windows (the default), light or dark, switched in place ----
        public string ThemeChoice => Theme.Normalize(prefs.Theme);
        public void SetTheme(string choice) { prefs.Theme = Theme.Normalize(choice); prefs.Save(); ApplyTheme(); }
        void ApplyTheme() { Look.Theme(Theme.IsDark(prefs.Theme, Look.AppsUseLightTheme()), settings); Render(); }
        public void Send(object message) => host.Send(message);
        public bool SetHotkey(string gesture)
        {
            if (!hotkey.Register(gesture)) { hotkey.Register(prefs.Hotkey); return false; }
            prefs.Hotkey = gesture; prefs.Save(); Render();
            ParseHotkey();
            mic.ToolTip = "语音（按住说话，松开发送；" + prefs.Hotkey + " 同）";
            return true;
        }
        public string HotkeyText => prefs.Hotkey;
        public void SetAutostart(bool on) { Autostart.Set(on); prefs.StartAtSignIn = on; prefs.Save(); }
        public void RestartHost() { hostUp = false; phase = "off"; Prep = "正在重启后台…"; settings?.Prep(); Say("正在重启后台…"); host.Restart(); }
        public void CancelPrepare() => host.Cancel();
        public void Quit()
        {
            pet?.Dispose();
            CancelVoice();
            host.Stop();
            hotkey.Dispose();
            tray?.Dispose();
            Application.Current.Shutdown();
        }
    }
}
