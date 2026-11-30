import { lstatSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { posix, win32 } from "node:path";

/** Lexical preflight only. Callers must separately verify real paths,
 * ownership, ACLs and every ancestor before trusting a local identity. */
export function normalizeRegistrationPath(value: unknown, platform: NodeJS.Platform): string | null {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) return null;
  if (platform === "win32") {
    // Local drive paths only: no UNC, device paths, drive-relative paths or ADS.
    if (!/^[A-Za-z]:[/\\]/.test(value)) return null;
    const parts = value.slice(3).split(/[/\\]+/).filter(Boolean);
    if (parts.some(part => /[<>:"|?*]/.test(part) || /[. ]$/.test(part) ||
        /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) return null;
    return win32.join(value.slice(0, 2).toUpperCase() + "\\", ...parts);
  }
  if (platform !== "darwin" || !value.startsWith("/") || value.split("/").some(part => part === "." || part === "..")) return null;
  return posix.normalize(value).replace(/\/$/, "") || "/";
}

// Inspect from the volume root down, prior to any config read. Windows' lstat
// alone does not expose every reparse tag. Reject write-capable ACEs for
// untrusted principals rather than trying to compute their effective access.
const windowsPathProof = String.raw`
$ErrorActionPreference = 'Stop'
$p = $env:ANET_ADOPT_PROOF_PATH
$root = [IO.Path]::GetPathRoot($p)
$drive = [IO.DriveInfo]::new($root)
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { exit 2 }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($sid, 'S-1-5-18', 'S-1-5-32-544')
$paths = @($root)
$current = $root
foreach ($part in $p.Substring($root.Length).Split([char]92)) {
  if (!$part) { continue }
  $current = [IO.Path]::Combine($current, $part)
  $paths += $current
}
foreach ($item in $paths) {
  if ([IO.File]::GetAttributes($item) -band [IO.FileAttributes]::ReparsePoint) { exit 3 }
  $acl = Get-Acl -LiteralPath $item
  $sd = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $sd.DiscretionaryAcl -or $trusted -notcontains $sd.Owner.Value) { exit 4 }
  foreach ($ace in $sd.DiscretionaryAcl) {
    if ($ace.AceFlags -band [Security.AccessControl.AceFlags]::InheritOnly) { continue }
    if ($ace.AceType -eq [Security.AccessControl.AceType]::AccessDenied) { continue }
    if ($ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed) { exit 4 }
    if ($trusted -contains $ace.SecurityIdentifier.Value) { continue }
    # Write data/EA/attributes, delete child/object, write DAC/owner,
    # and generic write/all. Creating a sibling at the volume root is OK.
    $mask = if ($item -eq $root -and $paths.Length -gt 1) { 0x500D0150 } else { 0x500D0156 }
    if ($ace.AccessMask -band $mask) { exit 4 }
  }
}
exit 0
`;

export function proveRegistrationPath(path: string, directory: boolean): string {
  const platform = process.platform;
  const normalized = normalizeRegistrationPath(path, platform);
  if (!normalized) throw Error("adopt_workdir_not_absolute");
  if (platform === "win32") {
    try {
      execFileSync(win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsPathProof, "utf16le").toString("base64")],
        { env: { ...process.env, ANET_ADOPT_PROOF_PATH: normalized }, timeout: 10_000, windowsHide: true, stdio: "ignore" });
    } catch (e: any) {
      throw Error(e?.status === 3 ? "adopt_path_not_regular" : "adopt_path_permissions_unproven");
    }
  } else {
    const uid = process.getuid?.();
    if (uid === undefined) throw Error("adopt_path_permissions_unproven");
    const paths = ["/"];
    for (const part of normalized.split("/").filter(Boolean)) paths.push(posix.join(paths.at(-1)!, part));
    for (const [i, part] of paths.entries()) {
      const st = lstatSync(part);
      if (st.isSymbolicLink() || (i < paths.length - 1 && !st.isDirectory())) throw Error("adopt_path_not_regular");
      if ((st.uid !== 0 && st.uid !== uid) || st.mode & 0o022) throw Error("adopt_path_permissions_unproven");
      // chmod bits don't describe macOS ACLs. Reject extended ACLs for now.
      const listing = execFileSync("/bin/ls", ["-lde", part], { encoding: "utf8", timeout: 3000, env: { LC_ALL: "C" } }).trimEnd();
      if (listing.includes("\n") || !/^[d-][rwxstST-]{9}[ @]/.test(listing)) throw Error("adopt_path_permissions_unproven");
    }
  }
  const st = lstatSync(normalized);
  if (st.isSymbolicLink() || (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) throw Error("adopt_path_not_regular");
  const actual = realpathSync.native(normalized);
  if (!registrationPathInRoots(actual, [normalized], platform) || !registrationPathInRoots(normalized, [actual], platform))
    throw Error("adopt_path_not_regular");
  return actual;
}

export function registrationPathInRoots(path: unknown, roots: readonly unknown[], platform: NodeJS.Platform): boolean {
  const child = normalizeRegistrationPath(path, platform);
  if (!child || !roots.length) return false;
  const parents = roots.map(root => normalizeRegistrationPath(root, platform));
  if (parents.some(root => root === null)) return false;
  const impl = platform === "win32" ? win32 : posix;
  return parents.some(root => {
    const rel = impl.relative(root!, child);
    return !impl.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${impl.sep}`);
  });
}
