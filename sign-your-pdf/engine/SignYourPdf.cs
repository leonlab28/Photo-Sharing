// Sign Your PDF - local engine.
//
// A tiny HTTP server bound to 127.0.0.1 that serves the browser app, stores
// saved signatures as files next to the program, and (on Windows) streams the
// absolute finger position from a Precision Touchpad so the touchpad can be
// used like a sheet of paper.
//
// Written for C# 5 on purpose: Windows PowerShell 5.1 compiles it with the
// .NET Framework compiler that ships with every Windows 10/11 install.

using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace SignYourPdf
{
    public static class Program
    {
        public const string AppId = "sign-your-pdf";
        const int FirstPort = 8765;
        const int PortTries = 10;
        const int MaxBody = 8 * 1024 * 1024;

        static string appDir;
        static string sigDir;
        static int port;
        static readonly object fileLock = new object();
        static readonly Regex idPattern = new Regex("^[a-z0-9-]{1,64}$");

        public static int Run(string rootDir)
        {
            return Run(rootDir, true);
        }

        public static int Run(string rootDir, bool openBrowser)
        {
            appDir = Path.GetFullPath(Path.Combine(rootDir, "app"));
            sigDir = Path.GetFullPath(Path.Combine(rootDir, "data", "signatures"));
            Directory.CreateDirectory(sigDir);

            TcpListener listener = null;
            for (int i = 0; i < PortTries && listener == null; i++)
            {
                int p = FirstPort + i;
                if (IsOurServer(p))
                {
                    Console.WriteLine("Sign Your PDF is already running - opening it in the browser.");
                    if (openBrowser) OpenBrowser(p);
                    return 0;
                }
                try
                {
                    TcpListener l = new TcpListener(IPAddress.Loopback, p);
                    l.Start();
                    listener = l;
                    port = p;
                }
                catch (SocketException) { }
            }
            if (listener == null)
            {
                Console.WriteLine("Could not find a free port between " + FirstPort + " and " + (FirstPort + PortTries - 1) + ".");
                return 1;
            }

            Touchpad.Start();

            string url = "http://localhost:" + port + "/";
            Console.WriteLine();
            Console.WriteLine("  Sign Your PDF is running at " + url);
            Console.WriteLine("  Touchpad: " + Touchpad.StatusText());
            Console.WriteLine("  Signatures are stored in: " + sigDir);
            Console.WriteLine();
            Console.WriteLine("  Keep this window open while you work. Close it to quit.");
            Console.WriteLine();
            if (openBrowser) OpenBrowser(port);

            while (true)
            {
                TcpClient client;
                try { client = listener.AcceptTcpClient(); }
                catch (SocketException) { continue; }
                Thread t = new Thread(HandleClient);
                t.IsBackground = true;
                t.Start(client);
            }
        }

        static void OpenBrowser(int p)
        {
            try { Process.Start("http://localhost:" + p + "/"); }
            catch (Exception) { Console.WriteLine("Open http://localhost:" + p + "/ in your browser."); }
        }

        static bool IsOurServer(int p)
        {
            try
            {
                using (TcpClient c = new TcpClient())
                {
                    IAsyncResult ar = c.BeginConnect(IPAddress.Loopback, p, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(400)) return false;
                    c.EndConnect(ar);
                    NetworkStream s = c.GetStream();
                    s.ReadTimeout = 1000;
                    byte[] req = Encoding.ASCII.GetBytes("GET /api/ping HTTP/1.1\r\nHost: localhost:" + p + "\r\nConnection: close\r\n\r\n");
                    s.Write(req, 0, req.Length);
                    MemoryStream ms = new MemoryStream();
                    byte[] buf = new byte[1024];
                    int n;
                    while ((n = s.Read(buf, 0, buf.Length)) > 0 && ms.Length < 8192) ms.Write(buf, 0, n);
                    return Encoding.ASCII.GetString(ms.ToArray()).Contains(AppId);
                }
            }
            catch (Exception) { return false; }
        }

        // ------------------------------------------------------------------
        // HTTP

        class Request
        {
            public string Method;
            public string Path;
            public Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            public byte[] Body = new byte[0];

            public string Header(string name)
            {
                string v;
                return Headers.TryGetValue(name, out v) ? v : null;
            }
        }

        static void HandleClient(object state)
        {
            TcpClient client = (TcpClient)state;
            try
            {
                client.NoDelay = true;
                NetworkStream ns = client.GetStream();
                ns.ReadTimeout = 30000;
                Request req = ReadRequest(ns);
                if (req == null) return;
                Route(req, ns);
            }
            catch (Exception) { }
            finally
            {
                try { client.Close(); } catch (Exception) { }
            }
        }

        static Request ReadRequest(NetworkStream ns)
        {
            MemoryStream head = new MemoryStream();
            int matched = 0;
            while (matched < 4)
            {
                int b = ns.ReadByte();
                if (b < 0) return null;
                head.WriteByte((byte)b);
                if (head.Length > 65536) return null;
                if ((matched == 0 || matched == 2) && b == '\r') matched++;
                else if ((matched == 1 || matched == 3) && b == '\n') matched++;
                else matched = (b == '\r') ? 1 : 0;
            }
            string[] lines = Encoding.ASCII.GetString(head.ToArray()).Split(new string[] { "\r\n" }, StringSplitOptions.None);
            string[] first = lines[0].Split(' ');
            if (first.Length < 2) return null;
            Request req = new Request();
            req.Method = first[0].ToUpperInvariant();
            string target = first[1];
            int q = target.IndexOf('?');
            if (q >= 0) target = target.Substring(0, q);
            req.Path = Uri.UnescapeDataString(target);
            for (int i = 1; i < lines.Length; i++)
            {
                int c = lines[i].IndexOf(':');
                if (c > 0) req.Headers[lines[i].Substring(0, c).Trim()] = lines[i].Substring(c + 1).Trim();
            }
            string cl = req.Header("Content-Length");
            if (cl != null)
            {
                int len;
                if (!int.TryParse(cl, out len) || len < 0 || len > MaxBody) return null;
                byte[] body = new byte[len];
                int read = 0;
                while (read < len)
                {
                    int n = ns.Read(body, read, len - read);
                    if (n <= 0) return null;
                    read += n;
                }
                req.Body = body;
            }
            return req;
        }

        static void Send(Stream s, int status, string contentType, byte[] body)
        {
            string reason = status == 200 ? "OK" : status == 204 ? "No Content" : status == 400 ? "Bad Request"
                : status == 403 ? "Forbidden" : status == 404 ? "Not Found" : status == 405 ? "Method Not Allowed" : "Error";
            StringBuilder h = new StringBuilder();
            h.Append("HTTP/1.1 ").Append(status).Append(' ').Append(reason).Append("\r\n");
            if (contentType != null) h.Append("Content-Type: ").Append(contentType).Append("\r\n");
            h.Append("Content-Length: ").Append(body.Length).Append("\r\n");
            h.Append("Cache-Control: no-store\r\n");
            h.Append("X-Content-Type-Options: nosniff\r\n");
            h.Append("Connection: close\r\n\r\n");
            byte[] hb = Encoding.ASCII.GetBytes(h.ToString());
            s.Write(hb, 0, hb.Length);
            if (body.Length > 0) s.Write(body, 0, body.Length);
            s.Flush();
        }

        static void SendJson(Stream s, int status, string json)
        {
            Send(s, status, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json));
        }

        static bool HostAllowed(Request req)
        {
            // Blocks DNS-rebinding: only requests addressed to this machine by name are served.
            string host = req.Header("Host");
            if (host == null) return false;
            host = host.ToLowerInvariant();
            if (host != "localhost:" + port && host != "127.0.0.1:" + port) return false;
            // Blocks other websites from changing data through the browser.
            string origin = req.Header("Origin");
            if (origin != null && req.Method != "GET")
            {
                origin = origin.ToLowerInvariant();
                if (origin != "http://localhost:" + port && origin != "http://127.0.0.1:" + port) return false;
            }
            return true;
        }

        static void Route(Request req, NetworkStream ns)
        {
            if (!HostAllowed(req)) { SendJson(ns, 403, "{\"error\":\"forbidden\"}"); return; }

            string p = req.Path;
            if (p == "/api/ping") { SendJson(ns, 200, "{\"app\":\"" + AppId + "\"}"); return; }
            if (p == "/api/touchpad") { SendJson(ns, 200, Touchpad.StatusJson()); return; }
            if (p == "/api/touchpad/stream") { Touchpad.Stream(ns); return; }
            if (p == "/api/signatures") { if (req.Method == "GET") ListSignatures(ns); else SendJson(ns, 405, "{}"); return; }
            if (p.StartsWith("/api/signatures/")) { SignatureItem(req, ns, p.Substring("/api/signatures/".Length)); return; }
            if (p == "/api/quit" && req.Method == "POST")
            {
                SendJson(ns, 200, "{\"ok\":true}");
                new Thread(delegate () { Thread.Sleep(300); Environment.Exit(0); }).Start();
                return;
            }
            if (p.StartsWith("/api/")) { SendJson(ns, 404, "{\"error\":\"not found\"}"); return; }
            if (req.Method != "GET" && req.Method != "HEAD") { SendJson(ns, 405, "{}"); return; }
            ServeStatic(ns, p);
        }

        static void ListSignatures(Stream s)
        {
            StringBuilder sb = new StringBuilder("[");
            lock (fileLock)
            {
                string[] files = Directory.GetFiles(sigDir, "*.json");
                Array.Sort(files, StringComparer.Ordinal);
                bool first = true;
                foreach (string f in files)
                {
                    string text;
                    try { text = File.ReadAllText(f, Encoding.UTF8).Trim(); }
                    catch (IOException) { continue; }
                    if (!text.StartsWith("{")) continue;
                    if (!first) sb.Append(',');
                    sb.Append(text);
                    first = false;
                }
            }
            sb.Append(']');
            SendJson(s, 200, sb.ToString());
        }

        static void SignatureItem(Request req, Stream s, string id)
        {
            if (!idPattern.IsMatch(id)) { SendJson(s, 400, "{\"error\":\"bad id\"}"); return; }
            string file = Path.Combine(sigDir, id + ".json");
            if (req.Method == "PUT")
            {
                string text = Encoding.UTF8.GetString(req.Body).Trim();
                if (!text.StartsWith("{") || !text.EndsWith("}")) { SendJson(s, 400, "{\"error\":\"expected a JSON object\"}"); return; }
                lock (fileLock)
                {
                    string tmp = file + ".tmp";
                    File.WriteAllText(tmp, text, new UTF8Encoding(false));
                    if (File.Exists(file)) File.Delete(file);
                    File.Move(tmp, file);
                }
                SendJson(s, 200, "{\"ok\":true}");
            }
            else if (req.Method == "DELETE")
            {
                lock (fileLock) { if (File.Exists(file)) File.Delete(file); }
                SendJson(s, 200, "{\"ok\":true}");
            }
            else SendJson(s, 405, "{}");
        }

        static void ServeStatic(Stream s, string path)
        {
            if (path == "/" || path == "") path = "/index.html";
            string rel = path.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
            string full;
            try { full = Path.GetFullPath(Path.Combine(appDir, rel)); }
            catch (Exception) { SendJson(s, 400, "{}"); return; }
            if (!full.StartsWith(appDir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
            {
                Send(s, 404, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Not found"));
                return;
            }
            Send(s, 200, MimeType(full), File.ReadAllBytes(full));
        }

        static string MimeType(string file)
        {
            switch (Path.GetExtension(file).ToLowerInvariant())
            {
                case ".html": return "text/html; charset=utf-8";
                case ".js": return "text/javascript; charset=utf-8";
                case ".mjs": return "text/javascript; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".json": return "application/json; charset=utf-8";
                case ".svg": return "image/svg+xml";
                case ".png": return "image/png";
                case ".ico": return "image/x-icon";
                case ".woff2": return "font/woff2";
                default: return "application/octet-stream";
            }
        }
    }

    // ----------------------------------------------------------------------
    // Precision Touchpad reader (Windows Raw Input, HID digitizer page).

    public static class Touchpad
    {
        static readonly object clientsLock = new object();
        static readonly List<BlockingCollection<string>> clients = new List<BlockingCollection<string>>();
        static volatile bool listening;
        static volatile string error;
        static volatile int deviceCount = -1;
        static double aspect = 1.6;
        static string lastMessage = "";

        public static bool IsWindows
        {
            get { return Environment.OSVersion.Platform == PlatformID.Win32NT; }
        }

        public static void Start()
        {
            if (!IsWindows) { error = "Finger signing on the touchpad needs Windows."; return; }
            try { deviceCount = TouchpadWindow.CountTouchpads(); }
            catch (Exception ex) { error = "Could not list input devices: " + ex.Message; return; }
            if (deviceCount == 0) { error = "No Windows Precision Touchpad was found."; return; }

            ManualResetEvent ready = new ManualResetEvent(false);
            Thread t = new Thread(delegate ()
            {
                TouchpadWindow w = null;
                try
                {
                    w = new TouchpadWindow();
                    listening = w.Register();
                    if (!listening) error = "Windows refused the touchpad registration (error " + Marshal.GetLastWin32Error() + ").";
                }
                catch (Exception ex) { error = "Touchpad setup failed: " + ex.Message; }
                ready.Set();
                if (listening) Application.Run();
                GC.KeepAlive(w);
            });
            t.IsBackground = true;
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            ready.WaitOne(3000);
        }

        public static string StatusText()
        {
            if (listening) return "ready (" + deviceCount + " precision touchpad" + (deviceCount == 1 ? "" : "s") + ")";
            return error ?? "starting";
        }

        public static string StatusJson()
        {
            StringBuilder sb = new StringBuilder("{");
            sb.Append("\"windows\":").Append(IsWindows ? "true" : "false");
            sb.Append(",\"listening\":").Append(listening ? "true" : "false");
            sb.Append(",\"devices\":").Append(deviceCount);
            sb.Append(",\"aspect\":").Append(aspect.ToString("0.####", CultureInfo.InvariantCulture));
            sb.Append(",\"message\":\"").Append(JsonEscape(listening ? "" : (error ?? ""))).Append('"');
            sb.Append('}');
            return sb.ToString();
        }

        internal static void SetAspect(double a)
        {
            if (a > 0.2 && a < 5) aspect = a;
        }

        static string JsonEscape(string s)
        {
            StringBuilder sb = new StringBuilder();
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < 32) sb.Append(' ');
                else sb.Append(c);
            }
            return sb.ToString();
        }

        // Called on the touchpad thread for every HID frame.
        internal static void Publish(string json)
        {
            if (json == lastMessage) return;
            lastMessage = json;
            lock (clientsLock)
            {
                foreach (BlockingCollection<string> c in clients) c.TryAdd(json);
            }
        }

        public static void Stream(NetworkStream ns)
        {
            BlockingCollection<string> queue = new BlockingCollection<string>(1024);
            lock (clientsLock) clients.Add(queue);
            try
            {
                byte[] head = Encoding.ASCII.GetBytes(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n" +
                    "retry: 1000\n\nevent: status\ndata: " + StatusJson() + "\n\n");
                ns.Write(head, 0, head.Length);
                ns.Flush();
                while (true)
                {
                    string msg;
                    byte[] b;
                    if (queue.TryTake(out msg, 15000)) b = Encoding.ASCII.GetBytes("data: " + msg + "\n\n");
                    else b = Encoding.ASCII.GetBytes(": keep-alive\n\n");
                    ns.Write(b, 0, b.Length);
                    ns.Flush();
                }
            }
            catch (Exception) { }
            finally
            {
                lock (clientsLock) clients.Remove(queue);
            }
        }
    }

    internal class TouchpadWindow : NativeWindow
    {
        const int WM_INPUT = 0x00FF;
        const uint RID_INPUT = 0x10000003;
        const uint RIDI_PREPARSEDDATA = 0x20000005;
        const uint RIDI_DEVICEINFO = 0x2000000b;
        const uint RIM_TYPEHID = 2;
        const uint RIDEV_INPUTSINK = 0x00000100;
        const int HidP_Input = 0;
        const int HIDP_STATUS_SUCCESS = 0x00110000;

        const ushort PAGE_GENERIC = 0x01;
        const ushort PAGE_DIGITIZER = 0x0D;
        const ushort USAGE_TOUCHPAD = 0x05;
        const ushort USAGE_X = 0x30;
        const ushort USAGE_Y = 0x31;
        const ushort USAGE_TIP = 0x42;
        const ushort USAGE_CONTACT_ID = 0x51;
        const ushort USAGE_CONTACT_COUNT = 0x54;

        [StructLayout(LayoutKind.Sequential)]
        struct RAWINPUTDEVICE
        {
            public ushort usUsagePage;
            public ushort usUsage;
            public uint dwFlags;
            public IntPtr hwndTarget;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct RAWINPUTHEADER
        {
            public uint dwType;
            public uint dwSize;
            public IntPtr hDevice;
            public IntPtr wParam;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct RAWINPUTDEVICELIST
        {
            public IntPtr hDevice;
            public uint dwType;
        }

        [StructLayout(LayoutKind.Explicit, Size = 32)]
        struct RID_DEVICE_INFO
        {
            [FieldOffset(0)] public uint cbSize;
            [FieldOffset(4)] public uint dwType;
            [FieldOffset(8)] public uint dwVendorId;
            [FieldOffset(12)] public uint dwProductId;
            [FieldOffset(16)] public uint dwVersionNumber;
            [FieldOffset(20)] public ushort usUsagePage;
            [FieldOffset(22)] public ushort usUsage;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct HIDP_CAPS
        {
            public ushort Usage;
            public ushort UsagePage;
            public ushort InputReportByteLength;
            public ushort OutputReportByteLength;
            public ushort FeatureReportByteLength;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 17)]
            public ushort[] Reserved;
            public ushort NumberLinkCollectionNodes;
            public ushort NumberInputButtonCaps;
            public ushort NumberInputValueCaps;
            public ushort NumberInputDataIndices;
            public ushort NumberOutputButtonCaps;
            public ushort NumberOutputValueCaps;
            public ushort NumberOutputDataIndices;
            public ushort NumberFeatureButtonCaps;
            public ushort NumberFeatureValueCaps;
            public ushort NumberFeatureDataIndices;
        }

        [StructLayout(LayoutKind.Explicit, Size = 72)]
        struct HIDP_VALUE_CAPS
        {
            [FieldOffset(0)] public ushort UsagePage;
            [FieldOffset(2)] public byte ReportID;
            [FieldOffset(3)] public byte IsAlias;
            [FieldOffset(4)] public ushort BitField;
            [FieldOffset(6)] public ushort LinkCollection;
            [FieldOffset(8)] public ushort LinkUsage;
            [FieldOffset(10)] public ushort LinkUsagePage;
            [FieldOffset(12)] public byte IsRange;
            [FieldOffset(13)] public byte IsStringRange;
            [FieldOffset(14)] public byte IsDesignatorRange;
            [FieldOffset(15)] public byte IsAbsolute;
            [FieldOffset(16)] public byte HasNull;
            [FieldOffset(17)] public byte Reserved;
            [FieldOffset(18)] public ushort BitSize;
            [FieldOffset(20)] public ushort ReportCount;
            [FieldOffset(32)] public uint UnitsExp;
            [FieldOffset(36)] public uint Units;
            [FieldOffset(40)] public int LogicalMin;
            [FieldOffset(44)] public int LogicalMax;
            [FieldOffset(48)] public int PhysicalMin;
            [FieldOffset(52)] public int PhysicalMax;
            [FieldOffset(56)] public ushort UsageMin; // NotRange.Usage when IsRange == 0
            [FieldOffset(58)] public ushort UsageMax;
        }

        [DllImport("user32.dll", SetLastError = true)]
        static extern bool RegisterRawInputDevices([In] RAWINPUTDEVICE[] devices, uint count, uint size);

        [DllImport("user32.dll", SetLastError = true)]
        static extern uint GetRawInputData(IntPtr hRawInput, uint command, IntPtr data, ref uint size, uint headerSize);

        [DllImport("user32.dll", SetLastError = true)]
        static extern uint GetRawInputDeviceList(IntPtr list, ref uint count, uint size);

        [DllImport("user32.dll", SetLastError = true, EntryPoint = "GetRawInputDeviceInfoW")]
        static extern uint GetRawInputDeviceInfo(IntPtr device, uint command, IntPtr data, ref uint size);

        [DllImport("hid.dll")]
        static extern int HidP_GetCaps(IntPtr preparsed, ref HIDP_CAPS caps);

        [DllImport("hid.dll")]
        static extern int HidP_GetValueCaps(int reportType, [In, Out] HIDP_VALUE_CAPS[] caps, ref ushort length, IntPtr preparsed);

        [DllImport("hid.dll")]
        static extern int HidP_GetUsageValue(int reportType, ushort usagePage, ushort linkCollection, ushort usage,
            out uint value, IntPtr preparsed, IntPtr report, uint reportLength);

        [DllImport("hid.dll")]
        static extern int HidP_GetUsages(int reportType, ushort usagePage, ushort linkCollection, [In, Out] ushort[] usages,
            ref uint usageLength, IntPtr preparsed, IntPtr report, uint reportLength);

        [DllImport("hid.dll")]
        static extern uint HidP_MaxUsageListLength(int reportType, ushort usagePage, IntPtr preparsed);

        class Slot
        {
            public ushort Link;
            public bool HasX, HasY, HasId;
            public int XMin, XMax, YMin, YMax;
        }

        class Device
        {
            public IntPtr Preparsed;
            public List<Slot> Slots = new List<Slot>();
            public bool HasContactCount;
            public ushort ContactCountLink;
            public ushort[] UsageBuffer;
        }

        readonly Dictionary<IntPtr, Device> devices = new Dictionary<IntPtr, Device>();
        readonly StringBuilder sb = new StringBuilder();

        public TouchpadWindow()
        {
            CreateHandle(new CreateParams()); // hidden, never shown
        }

        public bool Register()
        {
            RAWINPUTDEVICE[] rid = new RAWINPUTDEVICE[1];
            rid[0].usUsagePage = PAGE_DIGITIZER;
            rid[0].usUsage = USAGE_TOUCHPAD;
            rid[0].dwFlags = RIDEV_INPUTSINK; // receive input while the browser has focus
            rid[0].hwndTarget = Handle;
            return RegisterRawInputDevices(rid, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)));
        }

        public static int CountTouchpads()
        {
            uint count = 0;
            uint itemSize = (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICELIST));
            GetRawInputDeviceList(IntPtr.Zero, ref count, itemSize);
            if (count == 0) return 0;
            IntPtr list = Marshal.AllocHGlobal((int)(count * itemSize));
            int found = 0;
            try
            {
                uint got = GetRawInputDeviceList(list, ref count, itemSize);
                if (got == uint.MaxValue) return 0;
                for (int i = 0; i < (int)got; i++)
                {
                    RAWINPUTDEVICELIST item = (RAWINPUTDEVICELIST)Marshal.PtrToStructure(IntPtr.Add(list, i * (int)itemSize), typeof(RAWINPUTDEVICELIST));
                    if (item.dwType != RIM_TYPEHID) continue;
                    RID_DEVICE_INFO info;
                    if (GetInfo(item.hDevice, out info) && info.usUsagePage == PAGE_DIGITIZER && info.usUsage == USAGE_TOUCHPAD) found++;
                }
            }
            finally { Marshal.FreeHGlobal(list); }
            return found;
        }

        static bool GetInfo(IntPtr hDevice, out RID_DEVICE_INFO info)
        {
            info = new RID_DEVICE_INFO();
            uint size = (uint)Marshal.SizeOf(typeof(RID_DEVICE_INFO));
            IntPtr p = Marshal.AllocHGlobal((int)size);
            try
            {
                Marshal.WriteInt32(p, (int)size); // cbSize
                uint r = GetRawInputDeviceInfo(hDevice, RIDI_DEVICEINFO, p, ref size);
                if (r == uint.MaxValue || r == 0) return false;
                info = (RID_DEVICE_INFO)Marshal.PtrToStructure(p, typeof(RID_DEVICE_INFO));
                return true;
            }
            finally { Marshal.FreeHGlobal(p); }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_INPUT)
            {
                try { OnInput(m.LParam); }
                catch (Exception) { }
            }
            base.WndProc(ref m);
        }

        void OnInput(IntPtr hRawInput)
        {
            uint headerSize = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
            uint size = 0;
            GetRawInputData(hRawInput, RID_INPUT, IntPtr.Zero, ref size, headerSize);
            if (size == 0) return;
            IntPtr buf = Marshal.AllocHGlobal((int)size);
            try
            {
                if (GetRawInputData(hRawInput, RID_INPUT, buf, ref size, headerSize) == uint.MaxValue) return;
                RAWINPUTHEADER header = (RAWINPUTHEADER)Marshal.PtrToStructure(buf, typeof(RAWINPUTHEADER));
                if (header.dwType != RIM_TYPEHID) return;
                Device dev = GetDevice(header.hDevice);
                if (dev == null) return;
                int off = (int)headerSize;
                uint sizeHid = (uint)Marshal.ReadInt32(buf, off);
                uint count = (uint)Marshal.ReadInt32(buf, off + 4);
                IntPtr reports = IntPtr.Add(buf, off + 8);
                for (uint i = 0; i < count; i++)
                    HandleReport(dev, IntPtr.Add(reports, (int)(i * sizeHid)), sizeHid);
            }
            finally { Marshal.FreeHGlobal(buf); }
        }

        Device GetDevice(IntPtr hDevice)
        {
            Device dev;
            if (devices.TryGetValue(hDevice, out dev)) return dev;
            dev = BuildDevice(hDevice);
            devices[hDevice] = dev; // null is cached too: not a usable touchpad
            return dev;
        }

        static void Range(HIDP_VALUE_CAPS c, out int min, out int max)
        {
            min = c.LogicalMin;
            max = c.LogicalMax;
            if (max <= min && c.BitSize > 0 && c.BitSize < 32)
            {
                // Some descriptors declare an unsigned maximum that reads back negative.
                max = (int)((uint)c.LogicalMax & ((1u << c.BitSize) - 1));
            }
        }

        static bool Covers(HIDP_VALUE_CAPS c, ushort usage)
        {
            if (c.IsRange != 0) return usage >= c.UsageMin && usage <= c.UsageMax;
            return c.UsageMin == usage;
        }

        static Device BuildDevice(IntPtr hDevice)
        {
            uint size = 0;
            GetRawInputDeviceInfo(hDevice, RIDI_PREPARSEDDATA, IntPtr.Zero, ref size);
            if (size == 0) return null;
            IntPtr pre = Marshal.AllocHGlobal((int)size); // kept for the process lifetime
            if (GetRawInputDeviceInfo(hDevice, RIDI_PREPARSEDDATA, pre, ref size) == uint.MaxValue) { Marshal.FreeHGlobal(pre); return null; }

            HIDP_CAPS caps = new HIDP_CAPS();
            caps.Reserved = new ushort[17];
            if (HidP_GetCaps(pre, ref caps) != HIDP_STATUS_SUCCESS || caps.NumberInputValueCaps == 0) { Marshal.FreeHGlobal(pre); return null; }

            ushort n = caps.NumberInputValueCaps;
            HIDP_VALUE_CAPS[] vcaps = new HIDP_VALUE_CAPS[n];
            if (HidP_GetValueCaps(HidP_Input, vcaps, ref n, pre) != HIDP_STATUS_SUCCESS) { Marshal.FreeHGlobal(pre); return null; }

            Device dev = new Device();
            dev.Preparsed = pre;
            Dictionary<ushort, Slot> slots = new Dictionary<ushort, Slot>();
            double physW = 0, physH = 0, logW = 0, logH = 0;

            for (int i = 0; i < n; i++)
            {
                HIDP_VALUE_CAPS c = vcaps[i];
                if (c.UsagePage == PAGE_DIGITIZER && Covers(c, USAGE_CONTACT_COUNT))
                {
                    dev.HasContactCount = true;
                    dev.ContactCountLink = c.LinkCollection;
                    continue;
                }
                bool isX = c.UsagePage == PAGE_GENERIC && Covers(c, USAGE_X);
                bool isY = c.UsagePage == PAGE_GENERIC && Covers(c, USAGE_Y);
                bool isId = c.UsagePage == PAGE_DIGITIZER && Covers(c, USAGE_CONTACT_ID);
                if (!isX && !isY && !isId) continue;

                Slot s;
                if (!slots.TryGetValue(c.LinkCollection, out s))
                {
                    s = new Slot();
                    s.Link = c.LinkCollection;
                    slots[c.LinkCollection] = s;
                }
                int min, max;
                Range(c, out min, out max);
                if (isX && !s.HasX)
                {
                    s.HasX = true; s.XMin = min; s.XMax = max;
                    if (physW == 0 && c.PhysicalMax > c.PhysicalMin) physW = c.PhysicalMax - c.PhysicalMin;
                    if (logW == 0) logW = max - min;
                }
                if (isY && !s.HasY)
                {
                    s.HasY = true; s.YMin = min; s.YMax = max;
                    if (physH == 0 && c.PhysicalMax > c.PhysicalMin) physH = c.PhysicalMax - c.PhysicalMin;
                    if (logH == 0) logH = max - min;
                }
                if (isId) s.HasId = true;
            }

            foreach (Slot s in slots.Values)
                if (s.HasX && s.HasY && s.XMax > s.XMin && s.YMax > s.YMin) dev.Slots.Add(s);
            if (dev.Slots.Count == 0) { Marshal.FreeHGlobal(pre); return null; }
            dev.Slots.Sort(delegate (Slot a, Slot b) { return a.Link.CompareTo(b.Link); });

            uint maxUsages = HidP_MaxUsageListLength(HidP_Input, PAGE_DIGITIZER, pre);
            dev.UsageBuffer = new ushort[Math.Max(maxUsages, 8u)];

            if (physW > 0 && physH > 0) Touchpad.SetAspect(physW / physH);
            else if (logW > 0 && logH > 0) Touchpad.SetAspect(logW / logH);
            return dev;
        }

        void HandleReport(Device dev, IntPtr report, uint len)
        {
            int valid = dev.Slots.Count;
            if (dev.HasContactCount)
            {
                uint cc;
                if (HidP_GetUsageValue(HidP_Input, PAGE_DIGITIZER, dev.ContactCountLink, USAGE_CONTACT_COUNT, out cc, dev.Preparsed, report, len) == HIDP_STATUS_SUCCESS)
                {
                    // Hybrid mode: follow-up reports of one frame carry a count of 0.
                    // Only the first report matters, it holds the first finger.
                    if (cc == 0) return;
                    valid = Math.Min(valid, (int)cc);
                }
            }

            sb.Length = 0;
            sb.Append("{\"c\":[");
            int written = 0;
            for (int i = 0; i < valid; i++)
            {
                Slot s = dev.Slots[i];
                uint usageLen = (uint)dev.UsageBuffer.Length;
                if (HidP_GetUsages(HidP_Input, PAGE_DIGITIZER, s.Link, dev.UsageBuffer, ref usageLen, dev.Preparsed, report, len) != HIDP_STATUS_SUCCESS) continue;
                bool tip = false;
                for (int k = 0; k < usageLen; k++) if (dev.UsageBuffer[k] == USAGE_TIP) { tip = true; break; }
                if (!tip) continue;

                uint x, y, id = (uint)i;
                if (HidP_GetUsageValue(HidP_Input, PAGE_GENERIC, s.Link, USAGE_X, out x, dev.Preparsed, report, len) != HIDP_STATUS_SUCCESS) continue;
                if (HidP_GetUsageValue(HidP_Input, PAGE_GENERIC, s.Link, USAGE_Y, out y, dev.Preparsed, report, len) != HIDP_STATUS_SUCCESS) continue;
                if (s.HasId)
                {
                    uint v;
                    if (HidP_GetUsageValue(HidP_Input, PAGE_DIGITIZER, s.Link, USAGE_CONTACT_ID, out v, dev.Preparsed, report, len) == HIDP_STATUS_SUCCESS) id = v;
                }
                double nx = Clamp(((double)(int)x - s.XMin) / (s.XMax - s.XMin));
                double ny = Clamp(((double)(int)y - s.YMin) / (s.YMax - s.YMin));
                if (written > 0) sb.Append(',');
                sb.Append('[').Append(id).Append(',')
                  .Append(nx.ToString("0.#####", CultureInfo.InvariantCulture)).Append(',')
                  .Append(ny.ToString("0.#####", CultureInfo.InvariantCulture)).Append(']');
                written++;
            }
            sb.Append("]}");
            Touchpad.Publish(sb.ToString());
        }

        static double Clamp(double v)
        {
            return v < 0 ? 0 : (v > 1 ? 1 : v);
        }
    }
}
