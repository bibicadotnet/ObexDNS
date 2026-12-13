/**
 * Windows Automated Setup PowerShell Script Generator
 * Configures dnsproxy (DoH/DoT) + Zapret (WinWS DPI bypass) as auto-starting Windows services.
 */

export interface WindowsSetupOptions {
    origin: string;
    /** Profile / access point key. Omitted = default profile (DoH at /dns-query, DoT at dot.<domain>). */
    key?: string;
    dotDomain?: string;
    packageUrl?: string;
}

export function generateWindowsSetupScript(options: WindowsSetupOptions): string {
    const cleanOrigin = (options.origin || '').replace(/\/+$/, '');
    let hostname = 'obexdns';
    try {
        hostname = new URL(cleanOrigin).hostname;
    } catch {
        hostname = cleanOrigin.replace(/^https?:\/\//, '').split('/')[0].split(':')[0] || 'obexdns';
    }

    // Derive hostSlug from hostname (e.g. "user.bibica.net" -> "user-bibica-net")
    const hostSlug = hostname.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'obexdns';

    const defaultToolsUrl = 'https://github.com/bibicadotnet/ObexDNS/releases/download/windows-tools-setup/windows-tools-setup.zip';
    const packageUrl = options.packageUrl && options.packageUrl.trim() ? options.packageUrl.trim() : defaultToolsUrl;

    // No key: use the server's default profile (DoH canonical /dns-query, DoT on dot.<domain>).
    const key = (options.key || '').trim();
    const dohUpstream = key ? `${cleanOrigin}/${key}` : `${cleanOrigin}/dns-query`;
    const cleanDotDomain = (options.dotDomain || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
    const dotPrefix = key ? `${key}.` : (cleanDotDomain.startsWith('dot.') ? '' : 'dot.');
    const dotUpstreamLine = cleanDotDomain ? `  - tls://${dotPrefix}${cleanDotDomain}` : '';
    // The only two values an install really changes in config.yaml
    const upstreamLines = [`  - ${dohUpstream}`, dotUpstreamLine].filter(Boolean).join('\n');

    const reElevateUrl = key ? `${cleanOrigin}/setup.ps1?key=${encodeURIComponent(key)}` : `${cleanOrigin}/setup.ps1`;

    return `# ${hostname} DoH/DoT + Zapret DPI bypass - Auto Installer
if (!([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(544)) {
    Start-Process powershell.exe '-NoProfile -ExecutionPolicy Bypass -Command "irm \\"${reElevateUrl}\\" | iex"' -Verb RunAs
    exit
}
Clear-Host
\$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'

# ---- Shared code: used by the installer AND written out as uninstall.ps1 ----
\$lib = {
    \$ErrorActionPreference = \$WarningPreference = 'SilentlyContinue'
    \$slug   = '${hostSlug}'
    \$dir    = 'C:\\${hostSlug}-doh'
    \$svc    = '${hostSlug}-winws', '${hostSlug}-dnsproxy'
    \$backup = "\$dir\\dns-backup.txt"

    function Say(\$m, \$c = 'Gray') { Write-Host \$m -ForegroundColor \$c }
    function Get-Adapters { Get-NetAdapter | ? InterfaceDescription -notlike '*Loopback*' }

    # Reset both IPv4/IPv6 DNS, then apply any static servers ("DHCP" = leave automatic)
    function Set-Dns(\$i, \$v4, \$v6) {
        Set-DnsClientServerAddress -InterfaceIndex \$i -ResetServerAddresses
        foreach (\$s in \$v4, \$v6) { if (\$s -and \$s -ne 'DHCP') { Set-DnsClientServerAddress -InterfaceIndex \$i -ServerAddresses (\$s -split ',') } }
    }

    function Restore-Dns {
        \$b = @(Import-Csv \$backup -Encoding UTF8)
        if (\$b.Count -and -not (\$b.DNSv4 -match '127\\.0\\.0\\.1')) {
            \$b | % { Set-Dns \$_.InterfaceIndex \$_.DNSv4 \$_.DNSv6 }
        } else {
            Say '  No valid DNS backup, using fallback DNS (8.8.8.8, 1.1.1.1)' Yellow
            Get-Adapters | % { Set-Dns \$_.ifIndex '8.8.8.8,1.1.1.1' }
        }
    }

    if (!([System.Management.Automation.PSTypeName]'LockKiller').Type) {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class LockKiller {
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Auto)]
    public static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, string strSessionKey);

    [DllImport("rstrtmgr.dll")]
    public static extern int RmEndSession(uint pSessionHandle);

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Auto)]
    public static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames, uint nApplications, IntPtr rgApplications, uint nServices, IntPtr rgsServiceNames);

    [DllImport("rstrtmgr.dll")]
    public static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);

    [StructLayout(LayoutKind.Sequential)]
    public struct RM_UNIQUE_PROCESS {
        public int dwProcessId;
        public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    public struct RM_PROCESS_INFO {
        public RM_UNIQUE_PROCESS Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
        public string strAppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string strServiceShortName;
        public int ApplicationType;
        public uint AppStatus;
        public uint TSSessionId;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bRestartable;
    }

    public static List<int> GetLockers(string[] files) {
        uint handle;
        List<int> processes = new List<int>();
        if (files == null || files.Length == 0) return processes;
        if (RmStartSession(out handle, 0, Guid.NewGuid().ToString()) != 0) return processes;
        try {
            if (RmRegisterResources(handle, (uint)files.Length, files, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0) return processes;
            uint needed = 0;
            uint count = 0;
            uint reasons = 0;
            int res = RmGetList(handle, out needed, ref count, null, ref reasons);
            if (res == 234) {
                RM_PROCESS_INFO[] infos = new RM_PROCESS_INFO[needed];
                count = needed;
                if (RmGetList(handle, out needed, ref count, infos, ref reasons) == 0) {
                    for (int i = 0; i < count; i++) {
                        processes.Add(infos[i].Process.dwProcessId);
                    }
                }
            }
        } finally {
            RmEndSession(handle);
        }
        return processes;
    }
}
'@ -EA SilentlyContinue
    }

    function Kill-Lockers(\$path) {
        if (!(Test-Path \$path)) { return }
        # 1. Close open File Explorer windows browsing the path
        try {
            \$url = "file:///\$(\$path -replace '\\\\', '/')"
            (New-Object -ComObject Shell.Application).Windows() | ? {
                \$_.LocationURL -and (\$_.LocationURL -eq \$url -or \$_.LocationURL -like "\$url/*")
            } | % { \$_.Quit() }
        } catch {}

        # 2. Kill all processes locking ANY file in the path via native Windows Restart Manager
        try {
            \$files = @(Get-ChildItem \$path -Recurse -File -EA SilentlyContinue | % { \$_.FullName })
            if (\$files.Count -and ([System.Management.Automation.PSTypeName]'LockKiller').Type) {
                \$lockers = [LockKiller]::GetLockers(\$files)
                foreach (\$pidToKill in \$lockers) {
                    if (\$pidToKill -and \$pidToKill -ne \$PID) {
                        Stop-Process -Id \$pidToKill -Force -EA SilentlyContinue
                    }
                }
            }
        } catch {}

        # 3. Kill processes whose command line references this exact path (never by bare file name, which could belong to other apps)
        Get-CimInstance Win32_Process -EA SilentlyContinue | ? {
            \$_.CommandLine -and \$_.ProcessId -ne \$PID -and \$_.CommandLine -match ([regex]::Escape(\$path) + '(\\\\|"|\\s|\$)')
        } | % { Stop-Process -Id \$_.ProcessId -Force -EA SilentlyContinue }
    }

    function Unload-WinDivert {
        Get-CimInstance Win32_SystemDriver -Filter "Name LIKE 'WinDivert%'" -EA SilentlyContinue | % {
            sc.exe stop \$_.Name | Out-Null
            sc.exe delete \$_.Name | Out-Null
        }
        net stop WinDivert /y *>\$null
        Start-Sleep -m 1500
    }

    function Purge-Directory(\$p) {
        if (!(Test-Path \$p)) { return }
        Kill-Lockers \$p
        # Clear attributes that block deletion
        cmd.exe /c "attrib -r -s -h ""\$p\\*"" /s /d" *>\$null
        # Attempt to clear or remove log file specifically if still open/held
        Remove-Item "\$p\\dnsproxy\\dnsproxy.log" -Force -EA SilentlyContinue
        if (Test-Path "\$p\\dnsproxy\\dnsproxy.log") {
            Clear-Content "\$p\\dnsproxy\\dnsproxy.log" -Force -EA SilentlyContinue
        }
        # Aggressive cmd rd removal
        cmd.exe /c "rd /s /q ""\$p""" *>\$null
        if (Test-Path \$p) {
            Get-ChildItem \$p -Recurse -Force -EA SilentlyContinue | Sort-Object -Property FullName -Descending | Remove-Item -Force -Recurse -EA SilentlyContinue
            Remove-Item \$p -Force -Recurse -EA SilentlyContinue
        }
    }

    function Remove-Install {
        if (Test-Path \$dir) { Restore-Dns }
        # Older installers registered fixed service names without the slug. Remove them too, but only when they run
        # THIS folder's nssm.exe, so an unrelated service that happens to share the name is never touched.
        \$legacy = @(@('dnsproxy-service', 'winws-service') | ? {
            \$p = (Get-CimInstance Win32_Service -Filter "Name='\$_'" -EA SilentlyContinue).PathName
            \$p -and (\$p.Trim('"') -like "\$dir\\nssm.exe*")
        })
        Stop-Service (\$svc + \$legacy) -Force -EA SilentlyContinue
        (\$svc + \$legacy) | % { sc.exe stop \$_; sc.exe delete \$_ } | Out-Null
        # Only processes that run from this install folder, never another dnsproxy/winws elsewhere on the machine
        \$procs = @(Get-Process dnsproxy, winws, nssm, goodbyedpi -EA SilentlyContinue | ? { \$_.Path -like "\$dir\\*" })
        \$procs | Stop-Process -Force -EA SilentlyContinue
        Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" -EA SilentlyContinue | ? CommandLine -like "*\$slug-startup.vbs*" | % { Stop-Process -Id \$_.ProcessId -Force -EA SilentlyContinue }
        Remove-Item "\$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\\$slug.lnk" -Force -ErrorAction SilentlyContinue
        Unregister-ScheduledTask "\$slug-startup" -Confirm:\$false -ErrorAction SilentlyContinue
        if (\$procs) { \$procs | Wait-Process -Timeout 3 -EA SilentlyContinue }
        Unload-WinDivert
        for (\$i = 0; \$i -lt 3 -and (Test-Path \$dir); \$i++) {
            Purge-Directory \$dir
            if (Test-Path \$dir) { Start-Sleep 1 }
        }
    }
}
. \$lib

# ---- Installer-only helpers ----
function Fail(\$m) { Say "\`nERROR: \$m\`n" Red; Read-Host 'Press Enter to exit'; exit }

function Test-LocalDns {
    for (\$i = 0; \$i -lt 16; \$i++) {
        if (Resolve-DnsName google.com -Server 127.0.0.1 -DnsOnly -QuickTimeout) { return \$true }
        Start-Sleep -m 500
    }
}

function New-Svc(\$n, \$exe, \$p, \$disp, \$desc, \$dep) {
    & \$dir\\nssm.exe install \$n \$exe
    @{ AppDirectory = (Split-Path \$exe); AppParameters = \$p; DisplayName = \$disp; Description = \$desc; Start = 'SERVICE_AUTO_START' }.GetEnumerator() |
        % { & \$dir\\nssm.exe set \$n \$_.Key \$_.Value }
    sc.exe config \$n depend= \$dep
}

Say "\`n${hostname} DoH/DoT & Zapret DPI bypass - Auto Installer\`n" Cyan

# ---- Uninstall installs made from other domains first, so two copies never run side by side ----
# Installs are discovered on THIS machine (NSSM services + C:\\*-doh folders) instead of from a server-side list of
# domains, so an old install is found whatever domain it came from, even one the server no longer uses.
# Newest first, oldest last: the oldest install holds the original DNS backup, so its restore must win.
#
# A folder is treated as ours only when it carries the full signature this script writes:
# nssm.exe, uninstall.bat, uninstall.ps1, <slug>-restart.bat, the dnsproxy and zapret folders, and an
# uninstall.ps1 that names the service '<slug>-dnsproxy' with the SAME slug as the folder name.
# A folder that merely ends in -doh is never touched.
function Test-OurInstall(\$d) {
    if ((Split-Path \$d -Leaf) -match '^([A-Za-z0-9][A-Za-z0-9-]*)-doh\$') { \$slug = \$Matches[1] } else { return \$false }
    foreach (\$f in 'nssm.exe', 'uninstall.bat', 'uninstall.ps1', "\$slug-restart.bat", 'dnsproxy', 'zapret') {
        if (!(Test-Path (Join-Path \$d \$f))) { return \$false }
    }
    [bool](Select-String -Path (Join-Path \$d 'uninstall.ps1') -SimpleMatch "'\$slug-dnsproxy'" -Quiet)
}

function Find-OtherInstalls {
    \$found = @{}
    foreach (\$s in Get-CimInstance Win32_Service -EA SilentlyContinue) {
        if (\$s.Name -match '-(winws|dnsproxy)\$' -and \$s.PathName -match '^"?([A-Za-z]:\\\\[^\\\\"]+-doh)\\\\nssm\\.exe') { \$found[\$Matches[1]] = \$true }
    }
    foreach (\$d in Get-ChildItem 'C:\\' -Directory -Filter '*-doh' -Force -EA SilentlyContinue) { \$found[\$d.FullName] = \$true }
    \$found.Keys | ? { \$_ -ne \$dir -and (Test-OurInstall \$_) } | sort { (Get-Item \$_).CreationTime } -Descending
}

\$others = @(Find-OtherInstalls)

# ---- Read the user's current settings into memory BEFORE anything is removed ----
# Current folder first, then installs from other domains (newest first), so a move to a new domain keeps them.
\$keep = @{ Config = \$null; Slug = \$null; Blacklist = \$null }
foreach (\$c in @(\$dir) + \$others) {
    \$f1 = "\$c\\dnsproxy\\config.yaml"
    \$f2 = "\$c\\zapret\\blacklist.txt"
    if (\$null -eq \$keep.Config -and (Test-Path \$f1)) {
        \$keep.Config = [IO.File]::ReadAllText(\$f1)
        \$keep.Slug   = (Split-Path \$c -Leaf) -replace '-doh\$', ''
    }
    if (\$null -eq \$keep.Blacklist -and (Test-Path \$f2)) { \$keep.Blacklist = [IO.File]::ReadAllText(\$f2) }
}

# ---- Download the new package FIRST ----
# Nothing has been changed yet: if this fails, the current install (and its settings) stays exactly as it is.
\$zip = "\$env:TEMP\\${hostSlug}-tools.zip"

# Returns nothing on success, otherwise the error text. Every file in the zip is read in memory to prove the download
# is complete; nothing is written outside the zip, so antivirus rules for the install folder are not needed yet.
function Get-PackageError {
    try {
        Invoke-WebRequest "${packageUrl}" -OutFile \$zip -UseBasicParsing -EA Stop
        Add-Type -AssemblyName System.IO.Compression.FileSystem -EA Stop
        \$archive = [IO.Compression.ZipFile]::OpenRead(\$zip)
        try {
            \$names = @(\$archive.Entries | % { \$_.FullName -replace '\\\\', '/' -replace '^\\./', '' })
            foreach (\$f in 'nssm.exe', 'dnsproxy/dnsproxy.exe', 'zapret/winws.exe') {
                if (\$names -notcontains \$f) { return "the package does not contain \$f" }
            }
            foreach (\$e in \$archive.Entries) {
                \$stream = \$e.Open()
                try { \$stream.CopyTo([IO.Stream]::Null) } finally { \$stream.Dispose() }
            }
        } finally { \$archive.Dispose() }
    } catch { "\$_" }
}

Say 'Downloading ${hostSlug} package...'
\$dlErr = Get-PackageError
if (\$dlErr) {
    # A broken previous install leaves system DNS on a dead 127.0.0.1: borrow public DNS for one more try
    \$onLocalDns = @(Get-Adapters | % {
        \$s = (Get-DnsClientServerAddress -InterfaceIndex \$_.ifIndex -AddressFamily IPv4).ServerAddresses
        if (\$s -contains '127.0.0.1') { @{ Index = \$_.ifIndex; Servers = \$s } }
    })
    if (\$onLocalDns) {
        Say 'Download failed, retrying with public DNS...' Yellow
        \$onLocalDns | % { Set-DnsClientServerAddress -InterfaceIndex \$_.Index -ServerAddresses '8.8.8.8', '1.1.1.1' }
        Clear-DnsClientCache
        \$dlErr = Get-PackageError
        \$onLocalDns | % { Set-DnsClientServerAddress -InterfaceIndex \$_.Index -ServerAddresses \$_.Servers }
        Clear-DnsClientCache
    }
}
if (\$dlErr) { Fail "Failed to download package: \$dlErr\`nNothing was changed." }

foreach (\$o in \$others) {
    Say "Found existing installation at \$o, uninstalling..." Yellow
    # Cleaned up by this script's own code (restores DNS, removes services / startup entries / files).
    # Nothing from that folder is executed: anyone with an account on this PC can create folders under C:\\.
    & {
        \$dir    = \$o
        \$slug   = (Split-Path \$o -Leaf) -replace '-doh\$', ''
        \$svc    = "\$slug-winws", "\$slug-dnsproxy"
        \$backup = "\$dir\\dns-backup.txt"
        Remove-Install
    }
}
\$left = @(\$others | ? { Test-Path \$_ })
if (\$left) {
    Say "Note: Some files in \$(\$left -join ', ') are locked (e.g. open log or driver) and will be removed on reboot. Services have been removed. Continuing installation..." Yellow
}

# ---- Cleanup previous install ----
if (Test-Path \$dir) {
    Say 'Found existing installation, restoring DNS and cleaning up...'
    Remove-Install
    if (Test-Path \$dir) {
        Say "Existing directory \$dir has locked files (e.g. open log). Overwriting files and continuing..." Yellow
    }
}

# ---- Backup DNS ----
Say 'Backing up current DNS settings...'
New-Item -ItemType Directory "\$dir\\dnsproxy", "\$dir\\zapret" -Force | Out-Null
Get-Adapters | % {
    \$i = \$_.ifIndex
    \$d = 'IPv4', 'IPv6' | % { \$s = (Get-DnsClientServerAddress -InterfaceIndex \$i -AddressFamily \$_).ServerAddresses -join ','; if (\$s) { \$s } else { 'DHCP' } }
    [pscustomobject]@{ Name = \$_.Name; InterfaceIndex = \$i; DNSv4 = \$d[0]; DNSv6 = \$d[1] }
} | Export-Csv \$backup -NoTypeInformation -Encoding UTF8

# ---- Unpack the package ----
# A failure is reported only after the user's settings have been written back below.
\$unpackErr = \$null
try { Expand-Archive \$zip \$dir -Force -EA Stop } catch { \$unpackErr = "\$_" }
Remove-Item \$zip

# ---- Config files ----
# UTF-8 without BOM (a BOM would corrupt the first line of blacklist.txt)
function Write-Config(\$f, \$c) {
    \$t   = ((@(\$c) -split '\\r?\\n') -join "\`r\`n").TrimEnd() + "\`r\`n"
    \$enc = New-Object Text.UTF8Encoding \$false
    try { [IO.File]::WriteAllText(\$f, \$t, \$enc) }
    catch {
        Kill-Lockers (Split-Path \$f)
        Start-Sleep -m 500
        [IO.File]::WriteAllText(\$f, \$t, \$enc)
    }
}

# A line belongs to an install if its host, or a parent domain of it (cut at a dot), turns into that install's
# slug: dns.bibica.net and x4a35.dns.bibica.net belong to dns-bibica-net, my-dns.bibica.net does not.
function Test-Managed(\$v, \$slug) {
    \$h = ((\$v -replace '^[a-z]+://', '') -replace '[/:?#].*\$', '').ToLower()
    \$labels = @(\$h -split '\\.')
    for (\$i = 0; \$i -lt \$labels.Count; \$i++) {
        if (((\$labels[\$i..(\$labels.Count - 1)] -join '.') -replace '[^a-z0-9]+', '-') -eq \$slug) { return \$true }
    }
    \$false
}

# Keep the user's whole config.yaml; only the https:// / tls:// upstream lines of the old install are replaced
# by the new ones (put at the top of the list). Returns nothing when there is no "upstream:" list to edit.
function Merge-Upstream(\$text, \$slug, \$new) {
    \$lines = \$text -split '\\r?\\n'
    # The new lines take the indentation of the user's own list items, otherwise the YAML breaks
    \$indent = '  '; \$seen = \$false
    foreach (\$l in \$lines) {
        if (\$l -match '^upstream:\\s*(#.*)?\$') { \$seen = \$true; continue }
        if (\$seen -and \$l -notmatch '^\\s*(#.*)?\$') {
            if (\$l -match '^(\\s*)-(\\s|\$)') { \$indent = \$Matches[1] }
            break
        }
    }
    \$items = [string[]]@(\$new | % { \$indent + \$_.TrimStart() })
    \$out = New-Object 'Collections.Generic.List[string]'
    \$inUp = \$false; \$found = \$false
    foreach (\$l in \$lines) {
        if (\$l -match '^upstream:\\s*(#.*)?\$') {
            \$inUp = \$true; \$found = \$true
            \$out.Add(\$l); \$out.AddRange(\$items)
            continue
        }
        if (\$inUp) {
            if (\$l -match '^[^\\s#-]') { \$inUp = \$false }
            elseif (\$l -match '^\\s*-\\s*["'']?((https|tls)://[^"''\\s#]+)' -and (Test-Managed \$Matches[1] \$slug)) { continue }
        }
        \$out.Add(\$l)
    }
    if (\$found) { \$out }
}

\$upstream = @'
${upstreamLines}
'@ -split '\\r?\\n'

\$defaultConfig = @'
listen-addrs:
  - 127.0.0.1
listen-ports:
  - 53
upstream:
${upstreamLines}
bootstrap:
  - 1.1.1.1
  - 8.8.8.8
cache: false
'@

\$cfg = \$null
\$cfgNote = \$null
if (\$keep.Config) { \$cfg = Merge-Upstream \$keep.Config \$keep.Slug \$upstream }
\$usedKept = [bool]\$cfg
if (\$keep.Config -and !\$usedKept) {
    Write-Config "\$dir\\dnsproxy\\config.yaml.bak" \$keep.Config
    \$cfgNote = "Your previous config.yaml has no 'upstream:' list, so the default config is in use. Your old file is saved at \$dir\\dnsproxy\\config.yaml.bak"
}
\$cfgText = if (\$usedKept) { \$cfg } else { \$defaultConfig }
Write-Config "\$dir\\dnsproxy\\config.yaml" \$cfgText

# Zapret matches subdomains automatically, so www./store./api. variants are not needed
\$defaultBlacklist = -split 'pornhub.com linkedin.com medium.com bilibili.tv bbc.com bbc.co.uk steamcommunity.com steampowered.com
steamusercontent.com steamstatic.com rsload.net xvideos.com xvideos2.com xvideos3.com xnxx.com xhamster.com nyaa.si
lrepacks.net voa.gov rfa.org amnesty.org pastebin.com paste.ee javhd.today javhd.com spankbang.com javmost.com
beeg.com sextop1.net sextop1.sale youporn.com www.wattpad.com mangadex.org fitgirl-repacks.site voatiengviet.com
voz.vn rou.video'

# New default list + everything in the user's old list that is not a default (their own additions), without duplicates
\$bl = \$defaultBlacklist
if (\$null -ne \$keep.Blacklist) {
    \$have = @{}
    foreach (\$d in \$defaultBlacklist) { \$have[\$d.ToLower()] = \$true }
    \$extra = foreach (\$l in (\$keep.Blacklist -split '\\r?\\n')) {
        \$t = \$l.Trim()
        if (\$t -and !\$have[\$t.ToLower()]) { \$have[\$t.ToLower()] = \$true; \$t }
    }
    \$bl = @(\$defaultBlacklist) + @(\$extra)
}
Write-Config "\$dir\\zapret\\blacklist.txt" \$bl
if (\$unpackErr) { Fail "Failed to unpack the package: \$unpackErr\`nYour config.yaml and blacklist.txt are kept in \$dir. Run the installer again." }

# ---- Helper scripts ----
@'
@echo off
net session >nul 2>&1 || (powershell Start-Process '%~f0' -Verb RunAs & exit /b)
net stop ${hostSlug}-dnsproxy /y
net stop ${hostSlug}-winws /y
ipconfig /flushdns
net start ${hostSlug}-winws
net start ${hostSlug}-dnsproxy
pause
'@ | Set-Content "\$dir\\${hostSlug}-restart.bat" -Encoding ASCII

@"
@echo off
net session >nul 2>&1 || (powershell Start-Process '%~f0' -Verb RunAs & exit /b)
cd /d %TEMP%
powershell -NoProfile -ExecutionPolicy Bypass -File "\$dir\\uninstall.ps1"
pause
"@ | Set-Content "\$dir\\uninstall.bat" -Encoding ASCII

"\$lib\`nSet-Location \`$env:TEMP\`nRemove-Install\`nif (Test-Path \`$dir) { Say 'Some files are locked - delete \$dir after reboot' Yellow } else { Say 'Uninstall complete' Green }" |
    Set-Content "\$dir\\uninstall.ps1" -Encoding UTF8

# ---- Hosts file must exist ----
\$hosts = "\$env:SystemRoot\\System32\\drivers\\etc\\hosts"
if (!(Test-Path \$hosts)) { "# Default hosts file\`r\`n# 127.0.0.1 localhost\`r\`n# ::1 localhost" | Set-Content \$hosts -Encoding ASCII }

# ---- Create & start services, verify DNS ----
Say 'Creating and starting services...'
New-Svc ${hostSlug}-winws "\$dir\\zapret\\winws.exe" '--wf-tcp=80,443 --wf-udp=443 --hostlist=blacklist.txt --dpi-desync=fake,disorder2 --dpi-desync-fooling=badseq --dpi-desync-repeats=6' 'Zapret WinWS DPI Bypass' 'DPI bypass service for blocked websites' Tcpip *>\$null
New-Svc ${hostSlug}-dnsproxy "\$dir\\dnsproxy\\dnsproxy.exe" '--config-path=config.yaml --output=dnsproxy.log' 'DNSProxy DoH Service' 'DNS over HTTPS proxy using ${hostname}' Tcpip/${hostSlug}-winws *>\$null

# Returns nothing on success, otherwise the error text
function Start-Stack {
    try {
        foreach (\$s in \$svc) { Start-Service \$s -EA Stop; Start-Sleep -m 500 }
        if (Test-LocalDns) { return }
        'Services are running but DNS queries fail'
    } catch { "\$_" }
}

# Tell a port-53 conflict apart from a network/upstream problem
function Get-Diagnosis {
    \$ep = @(Get-NetUDPEndpoint -LocalPort 53 -EA SilentlyContinue) + @(Get-NetTCPEndpoint -LocalPort 53 -State Listen -EA SilentlyContinue)
    \$names = @(\$ep | ? { (\$_.LocalAddress -in '127.0.0.1', '0.0.0.0', '::') -and (\$_.OwningProcess -gt 0) } |
        % { (Get-Process -Id \$_.OwningProcess -EA SilentlyContinue).ProcessName } | ? { \$_ } | Sort-Object -Unique)
    if (\$names) { "Port 53 on 127.0.0.1 is already used by: \$(\$names -join ', '). Stop it and run the installer again." }
    else { 'Port 53 is free, so the cause is the network or the upstream: cannot reach ${hostname}. Check your internet, firewall or VPN.' }
}

\$err = Start-Stack
if (\$err -and \$usedKept) {
    # Failed with the user's config: retry with the default config to learn whether the config is the cause
    Say "Services failed with your existing config.yaml, retrying with the default config..." Yellow
    Stop-Service \$svc -Force
    Write-Config "\$dir\\dnsproxy\\config.yaml.bak" \$keep.Config
    Write-Config "\$dir\\dnsproxy\\config.yaml" \$defaultConfig
    \$err2 = Start-Stack
    if (\$err2) {
        # Still failing, so the config was not the cause: put the user's config back
        Stop-Service \$svc -Force
        Write-Config "\$dir\\dnsproxy\\config.yaml" \$cfg
        Remove-Item "\$dir\\dnsproxy\\config.yaml.bak" -Force
    } else {
        \$err = \$null
        \$cfgNote = "Your previous config.yaml did not work and was replaced by the default config. Your old file is saved at \$dir\\dnsproxy\\config.yaml.bak"
    }
}
if (\$err) {
    Stop-Service \$svc -Force
    Restore-Dns
    Fail "\$err\`n\$(Get-Diagnosis)\`nCheck log: \$dir\\dnsproxy\\dnsproxy.log"
}

# ---- Point system DNS to 127.0.0.1 ----
Say 'Configuring system DNS...'
foreach (\$a in Get-Adapters) { Set-Dns \$a.ifIndex 127.0.0.1 }
Clear-DnsClientCache

# ---- CDN check (display only) ----
Say "Verifying CDN Vietnam Optimization...\`n"
\$ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
if (\$me = Invoke-RestMethod https://api.ip.sb/geoip -UserAgent \$ua -TimeoutSec 5) {
    Say "Your Location: \$(\$me.city), \$(\$me.country)\`nYour ISP:      \$(\$me.asn_organization)\`n" Cyan
}
foreach (\$t in 'Tiktok.com v16-webapp-prime.tiktok.com', 'Bilibili.com upos-hz-mirrorakam.akamaized.net', 'Apple.com www.apple.com',
               'Amazon.com www.amazon.com', 'Ebay.com www.ebay.com', 'Douyin.com v3-dy-o.zjcdn.com',
               'Bilibili.tv www.bilibili.tv', 'Shopee.vn cf.shopee.vn', 'Lazada.vn img.lazcdn.com') {
    \$n, \$d = \$t -split ' '
    Start-Sleep -m 200
    \$p = Test-Connection \$d -Count 1
    if (!\$p) { Say "  \$(\$n.PadRight(15)) Error / Timeout" Red; continue }
    \$ms = \$p.ResponseTime
    \$l  = Invoke-RestMethod "https://ipinfo.io/\$(\$p.IPV4Address)/json" -TimeoutSec 5
    \$c  = if (\$ms -lt 10) { 'Green' } elseif (\$ms -lt 20) { 'Yellow' } else { 'Red' }
    Say "  \$(\$n.PadRight(15)) (\${ms}ms)\$(if (\$l) { " (\$($l.city), \$($l.org))" })" \$c
}

# ---- Done ----
# Only what was just configured is highlighted (Cyan); green/yellow/red stay reserved for the CDN latency test above.
Say "\`n========================================\`nInstallation complete!\`n========================================\`n" DarkGray
Say "System DNS: 127.0.0.1 (${hostname} DoH/DoT + Zapret DPI bypass)\`nServices:   running, auto-start on boot\`n" Cyan
Say "Install location: \$dir\`nRestart services: \$dir\\${hostSlug}-restart.bat\`nUninstall:        \$dir\\uninstall.bat\`n" Cyan
if (\$cfgNote) { Say "\$cfgNote\`n" Yellow }
Say 'Press any key to exit...' DarkGray
\$null = \$Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown')
`;
}