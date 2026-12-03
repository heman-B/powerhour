# Places a call through Phone Link: opens its "Call on PC" dialog with tel: and presses Call (UI Automation, by AutomationId).
# Calls started on the phone (adb) keep their audio on the phone; Phone Link's own calls bring it to the laptop.
# Exit 0 = Call pressed for exactly this number; any other exit = nothing pressed, no dialog left open, the reason on stdout.
param([Parameter(Mandatory)][ValidatePattern('^\+49[1-9]\d{4,12}$')][string]$Number)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$Children = [System.Windows.Automation.TreeScope]::Children
$Descendants = [System.Windows.Automation.TreeScope]::Descendants
$byId = { param($id) New-Object System.Windows.Automation.PropertyCondition($A::AutomationIdProperty, $id) }
$wanted = $Number.TrimStart('+')
$digits = { param($text) $d = $text -replace '\D', ''; if ($d.StartsWith('0')) { '49' + $d.Substring(1) } else { $d } }

# The dialog is a top-level window of its own, beside Phone Link's main window when that is open (probed 2026-12-02);
# the process's MainWindowHandle may name either, so every top-level window is searched.
function Get-PhoneLinkWindows {
  foreach ($process in Get-Process PhoneExperienceHost -ErrorAction SilentlyContinue) {
    $own = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $process.Id)
    $A::RootElement.FindAll($Children, $own)
  }
}
function Get-Dialogs {
  foreach ($window in Get-PhoneLinkWindows) {
    # A number saved as a contact shows its name in DisplayName and the number in PhoneNumber; any other number shows
    # in DisplayName and PhoneNumber is absent (probed 2026-12-02). Only exact digits are pressed.
    $numberText = $window.FindFirst($Descendants, (& $byId 'DialConfirmationPhoneNumber'))
    if ($null -eq $numberText) { $numberText = $window.FindFirst($Descendants, (& $byId 'DialConfirmationDisplayName')) }
    $button = $window.FindFirst($Descendants, (& $byId 'DialConfirmationDialButton'))
    if ($null -ne $numberText -and $null -ne $button) { [pscustomobject]@{ Window = $window; Shown = $numberText.Current.Name; Button = $button } }
  }
}
function Close-Dialog($dialog) {
  try { $dialog.Window.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close() } catch { "could not close the dialog for $($dialog.Shown): $_" }
}

# A dialog left open from an earlier try must never be pressed by hand or by this script: close them all first.
foreach ($stale in @(Get-Dialogs)) { Close-Dialog $stale | Out-Null }

$waitMs = 30000 # Phone Link starting cold takes up to ~20 s
$clock = [Diagnostics.Stopwatch]::StartNew()
Start-Process "tel:$Number"
$shown = $null
while ($clock.ElapsedMilliseconds -lt $waitMs) {
  foreach ($dialog in @(Get-Dialogs)) {
    $shown = $dialog.Shown
    if ((& $digits $shown) -ne $wanted) { continue }
    $dialog.Button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    exit 0
  }
  Start-Sleep -Milliseconds 200
}
foreach ($left in @(Get-Dialogs)) { Close-Dialog $left }
if ($null -eq $shown) {
  $seen = @(Get-PhoneLinkWindows | ForEach-Object { "'$($_.Current.Name)'" }) -join ', '
  "no Phone Link call window within $($waitMs / 1000) s (Phone Link windows: $(if ($seen) { $seen } else { 'none' })): is the phone linked?"
}
else { "Phone Link shows $shown, not ${Number}: nothing pressed" }
exit 1
