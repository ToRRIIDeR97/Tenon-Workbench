import * as Process from "./process"

const windowsScript = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TenonTrash {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Operation {
    public IntPtr hwnd;
    public uint wFunc;
    [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;
    [MarshalAs(UnmanagedType.LPWStr)] public string pTo;
    public ushort fFlags;
    [MarshalAs(UnmanagedType.Bool)] public bool aborted;
    public IntPtr mappings;
    [MarshalAs(UnmanagedType.LPWStr)] public string title;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHFileOperationW(ref Operation operation);
  const uint Delete = 3;
  const ushort Silent = 0x4, NoConfirmation = 0x10, AllowUndo = 0x40, NoErrorUi = 0x400, WarnBeforePermanentDelete = 0x4000;
  public static int Move(string path) {
    var operation = new Operation {
      wFunc = Delete,
      pFrom = path + "\\0",
      fFlags = Silent | NoConfirmation | AllowUndo | NoErrorUi | WarnBeforePermanentDelete
    };
    var code = SHFileOperationW(ref operation);
    return operation.aborted ? -1 : code;
  }
}
'@
$code = 0
foreach ($attempt in 1..5) {
  $code = [TenonTrash]::Move($env:TENON_TRASH_PATH)
  if ($code -le 0) { break }
  Start-Sleep -Milliseconds 400
}
if ($code -ne 0 -or (Test-Path -LiteralPath $env:TENON_TRASH_PATH)) {
  [Console]::Error.WriteLine("Recycle Bin error $code")
  exit 1
}
`

const macScript = `
function run(argv) {
  ObjC.import("Foundation")
  const url = $.NSURL.fileURLWithPath(argv[0])
  if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, null, null)) throw new Error("Trash refused the item")
}
`

export function command(target: string, platform: NodeJS.Platform = process.platform) {
  if (platform === "win32")
    return {
      cmd: [
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(windowsScript, "utf16le").toString("base64"),
      ],
      env: { TENON_TRASH_PATH: target },
    }
  if (platform === "darwin")
    return { cmd: ["/usr/bin/osascript", "-l", "JavaScript", "-e", macScript, target], env: {} }
  return { cmd: ["gio", "trash", "--", target], env: {} }
}

export async function move(target: string) {
  const input = command(target)
  await Process.run(input.cmd, { env: { ...process.env, ...input.env } })
}

export * as Trash from "./trash"
