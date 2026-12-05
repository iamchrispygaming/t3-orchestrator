// The real Notifier: shows a notification with the operating system's own tools,
// with no extra dependency. Covered by the manual smoke test only.
//
// - Windows: a toast through Windows PowerShell's WinRT bindings. Clicking it opens
//   the dashboard URL in the default browser (a new tab; reusing an open one is not
//   something a toast can ask for).
// - macOS: `osascript` `display notification` (clicking it can't open a URL).
// - Linux and others: `notify-send` (no click-through either).
//
// The text never reaches a command line or a shell: the PowerShell script is a fixed
// string and the notification goes in on stdin as base64 JSON; `osascript` and
// `notify-send` take it as plain arguments. Anything that fails is printed instead.
import { spawn } from 'node:child_process';
import type { Notification, Notifier } from './notifier.ts';

// Reads {title, body, url} from stdin and shows it as a toast that opens `url` on click.
// Base64 keeps non-ASCII text intact whatever the console code page is.
const TOAST_SCRIPT = `
$ErrorActionPreference = 'Stop'
$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))
$n = $json | ConvertFrom-Json
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast activationType="protocol"><visual><binding template="ToastGeneric"><text/><text/></binding></visual></toast>')
$xml.SelectSingleNode('/toast').SetAttribute('launch', $n.url)
$texts = $xml.GetElementsByTagName('text')
[void]$texts.Item(0).AppendChild($xml.CreateTextNode($n.title))
[void]$texts.Item(1).AppendChild($xml.CreateTextNode($n.body))
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
`;

function encodedCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function osNotifier(
  platform: NodeJS.Platform = process.platform,
  print: (message: string) => void = console.log,
): Notifier {
  const fallback = (n: Notification) => print(`${n.title}: ${n.body.replace(/\n/g, '; ')} (${n.url})`);
  const show = (command: string, args: string[], n: Notification, stdin?: string) => {
    const child = spawn(command, args, { stdio: [stdin === undefined ? 'ignore' : 'pipe', 'ignore', 'ignore'], windowsHide: true });
    let failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      fallback(n);
    };
    child.on('error', fail);
    child.on('exit', (code) => code !== 0 && fail());
    if (stdin !== undefined) {
      child.stdin?.on('error', () => {}); // a process that never started reports through 'error'
      child.stdin?.end(stdin);
    }
  };
  return {
    notify(n) {
      if (platform === 'win32') {
        const payload = Buffer.from(JSON.stringify(n), 'utf8').toString('base64');
        show('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand(TOAST_SCRIPT)], n, payload);
      } else if (platform === 'darwin') {
        const script = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv)', 'end run'];
        show('osascript', [...script.flatMap((line) => ['-e', line]), n.title, n.body], n);
      } else {
        show('notify-send', ['--app-name=T3 Orchestrator', '--', n.title, `${n.body}\n${n.url}`], n);
      }
    },
  };
}
