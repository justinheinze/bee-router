// A per-user Task Scheduler logon task. It runs under the same account as
// "bee login", without storing a password or requesting elevated privileges.
import { execFileSync } from "node:child_process";
import { win32 } from "node:path";
import { run } from "./proc.mjs";

const system = (...parts) => win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);
const powershell = system("WindowsPowerShell", "v1.0", "powershell.exe");
const source = "github.com/justinheinze/bee-router";
const xml = s => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function currentSid() {
  const identity = execFileSync(system("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = identity.match(/S-1-[\d-]+/)?.[0];
  if (!sid) throw new Error("Could not identify the Windows account for Task Scheduler.");
  return sid;
}

export function windowsTask({ name, configPath, node, bin, sid = currentSid() }) {
  // Task Scheduler expands environment variables in action fields. PowerShell
  // also treats curly quotes as delimiters. Keep every path a literal.
  for (const path of [configPath, node, bin]) {
    if (/["\r\n%]/.test(path)) throw new Error('A scheduled task path cannot contain quotes, line breaks or "%".');
  }
  const literal = path => "'" + path.replace(/['‘’‚‛]/g, "$&$&") + "'";
  const command = `& ${literal(node)} ${literal(bin)} run --config ${literal(configPath)}; exit $LASTEXITCODE`;
  const path = `Worker Bee - ${name} - ${sid}`;
  return {
    kind: "task", name, path, configPath, logs: "Settings → Log in the Worker Bee console",
    content: `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Source>${source}</Source><Description>Worker Bee conversation router</Description></RegistrationInfo>
  <Triggers><LogonTrigger><UserId>${sid}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Owner">
    <UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>
  </Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Owner"><Exec>
    <Command>${xml(powershell)}</Command>
    <Arguments>-NoProfile -NonInteractive -WindowStyle Hidden -Command "${xml(command)}"</Arguments>
    <WorkingDirectory>${xml(win32.dirname(configPath))}</WorkingDirectory>
  </Exec></Actions>
</Task>`,
  };
}

// COM exposes numeric task states on every Windows locale. Pass the task
// separately from the fixed management script so no path becomes script text.
const manage = String.raw`
$ErrorActionPreference = 'Stop'
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
$name = $env:WORKER_BEE_TASK
$task = $folder.GetTasks(1) | Where-Object { $_.Name -eq $name }
if ($task -and $task.Definition.RegistrationInfo.Source -ne '${source}') {
  throw 'A different application owns this task name. Use --name to choose another.'
}
if ($env:WORKER_BEE_ACTION -eq 'status') {
  if (!$task) { 'absent' } elseif ($task.State -eq 4) { 'running' } else { 'stopped' }
  exit 0
}
function Stop-WorkerBee {
  param($runningTask)
  if ($runningTask) {
    try { $runningTask.Stop(0) } catch {}
  }
  $cfg = $env:WORKER_BEE_CONFIG
  $cfgEsc = if ($cfg) { $cfg.Replace("'", "''") } else { $null }
  function Get-RouterProcs {
    if (-not $cfg) { return @() }
    @(Get-CimInstance Win32_Process | Where-Object {
      $_.ProcessId -ne $PID -and $_.CommandLine -and
      $_.CommandLine.IndexOf('run --config', [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
      ($_.CommandLine.IndexOf($cfg, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
       $_.CommandLine.IndexOf($cfgEsc, [StringComparison]::OrdinalIgnoreCase) -ge 0)
    })
  }
  foreach ($p in (Get-RouterProcs)) {
    try { & "$env:SystemRoot\System32\taskkill.exe" /pid $p.ProcessId /t /f 2>$null | Out-Null } catch {}
  }
  $deadline = (Get-Date).AddSeconds(5)
  while ((Get-Date) -lt $deadline) {
    $stillTask = $false
    if ($runningTask) { try { $stillTask = $runningTask.State -eq 4 } catch {} }
    if (-not $stillTask -and (Get-RouterProcs).Count -eq 0) { break }
    Start-Sleep -Milliseconds 100
  }
}
if ($env:WORKER_BEE_ACTION -eq 'uninstall') {
  if ($task) {
    Stop-WorkerBee $task
    $folder.DeleteTask($name, 0)
  } else {
    Stop-WorkerBee $null
  }
  exit 0
}
# TASK_CREATE or TASK_UPDATE, TASK_LOGON_INTERACTIVE_TOKEN
$flags = if ($task) { 4 } else { 2 }
$task = $folder.RegisterTask($name, $env:WORKER_BEE_XML, $flags, $null, $null, 3, $null)
if ($env:WORKER_BEE_ACTION -eq 'start') {
  if ($task.State -eq 4) { Stop-WorkerBee $task }
  $null = $task.Run($null)
}
`;

export async function manageTask(task, action) {
  const output = await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", manage], {
    timeoutMs: 30_000,
    env: {
      WORKER_BEE_TASK: task.path,
      WORKER_BEE_XML: task.content,
      WORKER_BEE_CONFIG: task.configPath ?? "",
      WORKER_BEE_ACTION: action,
    },
  });
  return output.trim();
}
