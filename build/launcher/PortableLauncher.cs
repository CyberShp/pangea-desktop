using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

[assembly: AssemblyTitle("PANGEA Desktop")]
[assembly: AssemblyProduct("PANGEA Desktop")]
[assembly: AssemblyDescription("PANGEA Desktop version launcher")]
[assembly: AssemblyVersion("1.0.0.0")]

namespace Pangea
{
    // This binary stays outside every Electron version. Keep its on-disk protocol
    // backwards compatible: an ordinary update must never replace the launcher.
    public static class PortableLauncher
    {
        [DataContract]
        private sealed class Record
        {
            [DataMember] public int schema_version { get; set; }
            [DataMember] public string active { get; set; }
            [DataMember] public long generation { get; set; }
            [DataMember] public string transaction_id { get; set; }
            [DataMember] public string version { get; set; }
            [DataMember] public string manifest_sha256 { get; set; }
            [DataMember] public string candidate_id { get; set; }
            [DataMember] public string state { get; set; }
            [DataMember] public string plan_path { get; set; }
            [DataMember] public int worker_pid { get; set; }
            [DataMember] public string worker_started_at { get; set; }
            [DataMember] public string install_root { get; set; }
        }

        [DataContract]
        private sealed class Manifest
        {
            [DataMember] public Entry[] files { get; set; }
        }

        [DataContract]
        private sealed class Entry
        {
            [DataMember] public string path { get; set; }
            [DataMember] public string sha256 { get; set; }
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern int MessageBoxW(IntPtr owner, string text, string caption, uint flags);

        private static int Main(string[] args)
        {
            try
            {
                ProcessStartInfo start = Resolve(AppDomain.CurrentDomain.BaseDirectory, args);
                using (Process child = Process.Start(start))
                {
                    if (child == null) throw new IOException("进程未启动。");
                }
                return 0;
            }
            catch (Exception error)
            {
                MessageBoxW(IntPtr.Zero, "启动失败，请保留安装目录和升级记录。\n" + error.Message,
                    "PANGEA Desktop", 0x10);
                return 1;
            }
        }

        // Use component names only. No journal or pointer can supply a new executable path.
        private static string Check(string path, bool directory)
        {
            FileAttributes attrs = File.GetAttributes(path);
            if ((attrs & FileAttributes.ReparsePoint) != 0 || directory != ((attrs & FileAttributes.Directory) != 0))
                throw new IOException("启动路径类型或连接异常：" + path);
            return path;
        }

        private static string Folder(string parent, string name)
        {
            return Check(Path.Combine(parent, name), true);
        }

        private static FileStream Open(string path)
        {
            // A reader must not block the worker's atomic replacement of its JSON.
            return File.Open(Check(path, false), FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
        }

        private static Record Read(string path)
        {
            using (FileStream stream = Open(path))
            {
                if (stream.Length > 1024 * 1024) throw new IOException("升级记录过大。");
                if (stream.ReadByte() != 0xEF || stream.ReadByte() != 0xBB || stream.ReadByte() != 0xBF)
                    stream.Position = 0;
                Record record = (Record)new DataContractJsonSerializer(typeof(Record)).ReadObject(stream);
                if (record == null) throw new IOException("升级记录为空。");
                return record;
            }
        }

        private static bool WorkerAlive(Record tx)
        {
            DateTime started;
            if (tx.worker_pid <= 0 || !DateTime.TryParseExact(tx.worker_started_at, "o", CultureInfo.InvariantCulture,
                DateTimeStyles.RoundtripKind, out started) || started.Kind != DateTimeKind.Utc)
                throw new IOException("升级进程记录异常。");
            try
            {
                using (Process worker = Process.GetProcessById(tx.worker_pid))
                    return !worker.HasExited && worker.StartTime.ToUniversalTime() == started;
            }
            catch (ArgumentException) { return false; } // PID no longer exists.
            catch (InvalidOperationException) { return false; } // Exited during inspection.
        }

        private static string Sha256(Stream stream)
        {
            using (SHA256 digest = SHA256.Create())
                return BitConverter.ToString(digest.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        }

        private static string VersionRoot(string root, string id, string digest, bool recovery)
        {
            if (!Regex.IsMatch(id ?? "", @"\Av[0-9a-f]{12}\z"))
                throw new IOException("无效的程序版本目录。");
            string version = Folder(Folder(root, "versions"), id);
            string update = Folder(Folder(version, "resources"), "update");
            using (FileStream stream = Open(Path.Combine(update, "pangea-package-manifest.json")))
            {
                if (stream.Length > 64 * 1024 * 1024 || Sha256(stream) != digest)
                    throw new IOException("版本清单与升级记录不匹配。");
                if (!recovery) return version;
                // Parse the large file list only for crash recovery. Never run a script
                // from an arbitrary transaction directory or trust a modified helper.
                stream.Position = 0;
                var settings = new DataContractJsonSerializerSettings { MaxItemsInObjectGraph = 2000000 };
                Manifest manifest = (Manifest)new DataContractJsonSerializer(typeof(Manifest), settings).ReadObject(stream);
                string helper = Path.Combine(update, "apply-portable-update.ps1");
                using (FileStream script = Open(helper))
                {
                    Entry entry = Array.Find(manifest.files, x => x.path == "resources/update/apply-portable-update.ps1");
                    if (entry == null || script.Length > 2 * 1024 * 1024 || Sha256(script) != entry.sha256)
                        throw new IOException("恢复助手与版本清单不匹配。");
                }
                return helper;
            }
        }

        // Quote using the Windows C runtime rules, including empty arguments,
        // embedded quotes and backslashes immediately preceding a closing quote.
        private static string Quote(string value)
        {
            StringBuilder result = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in value)
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') slashes = slashes * 2 + 1;
                result.Append('\\', slashes).Append(c);
                slashes = 0;
            }
            return result.Append('\\', slashes * 2).Append('"').ToString();
        }

        private static ProcessStartInfo HiddenPowerShell(string directory, string command)
        {
            string shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            ProcessStartInfo info = new ProcessStartInfo(shell, "-NoLogo -NoProfile -NonInteractive -Sta " + command);
            info.WorkingDirectory = directory;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.WindowStyle = ProcessWindowStyle.Hidden;
            info.EnvironmentVariables.Remove("PSModulePath");
            return info;
        }

        private static ProcessStartInfo Recover(string root, Record tx)
        {
            string profile = Environment.GetEnvironmentVariable("PANGEA_USER_DATA_DIR");
            if (String.IsNullOrWhiteSpace(profile))
                profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "pangea-desktop");
            string run = Path.GetFileName(Path.GetDirectoryName(tx.plan_path));
            if (!Regex.IsMatch(run ?? "", @"\Arun-[a-zA-Z0-9_-]+\z"))
                throw new IOException("升级记录中的任务目录无效。");
            string dir = Folder(Folder(Check(Path.GetFullPath(profile.Trim()), true), "updates"), run);
            string plan = Path.Combine(dir, "update-plan.json");
            if (!String.Equals(plan, tx.plan_path, StringComparison.OrdinalIgnoreCase)
                || !String.Equals(root, Read(plan).install_root, StringComparison.OrdinalIgnoreCase))
                throw new IOException("恢复计划与当前安装目录不匹配。");

            string helper = VersionRoot(root, tx.candidate_id, tx.manifest_sha256, true);
            return HiddenPowerShell(dir, "-ExecutionPolicy Bypass -File " + Quote(helper) +
                " -PlanPath " + Quote(plan) + " -ResumeSwitch");
        }

        public static ProcessStartInfo Resolve(string installation, string[] args)
        {
            string root = Check(Path.GetFullPath(installation).TrimEnd(Path.DirectorySeparatorChar), true);
            string control = Folder(root, ".pangea-switch");
            Record tx;
            try { tx = Read(Path.Combine(control, "transaction.json")); }
            catch (FileNotFoundException) { tx = null; }
            if (tx != null)
            {
                if (tx.schema_version != 2) throw new IOException("无法识别升级记录。");
                if (tx.state == "testing" || tx.state == "switching")
                {
                    if (!WorkerAlive(tx)) return Recover(root, tx);
                    // The first upgrade may still need to restore the original EXE.
                    // Holding this process open for a modal dialog blocks that rollback.
                    return HiddenPowerShell(Environment.SystemDirectory,
                        "-Command \"Add-Type -AssemblyName System.Windows.Forms; " +
                        "[void][System.Windows.Forms.MessageBox]::Show('正在切换版本，请查看升级进度窗口。'," +
                        "'PANGEA Desktop','OK','Information')\"");
                }
                if (tx.state != "committed" && tx.state != "restored")
                    throw new IOException("升级尚未完成，请查看升级记录。");
            }
            Record current = Read(Path.Combine(control, "current.json"));
            if (current.schema_version != 1 || current.generation <= 0 || String.IsNullOrEmpty(current.version)
                || !Regex.IsMatch(current.transaction_id ?? "", @"\A[0-9a-f]{32}\z"))
                throw new IOException("当前版本记录无效。");
            string active = VersionRoot(root, current.active, current.manifest_sha256, false);
            string exe = Check(Path.Combine(active, "PANGEA Desktop.exe"), false);
            return new ProcessStartInfo(exe, String.Join(" ", Array.ConvertAll(args, Quote))) {
                UseShellExecute = false, WorkingDirectory = active
            };
        }
    }
}
