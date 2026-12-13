Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
py = base & "\.venv\Scripts\pythonw.exe"
script = base & "\scripts\launch_background.py"
If Not fso.FileExists(py) Then
  MsgBox "Missing .venv\Scripts\pythonw.exe. Run start.bat first.", 16, "WeiboChatDesk"
  WScript.Quit 1
End If
If Not fso.FileExists(script) Then
  MsgBox "Missing scripts\launch_background.py.", 16, "WeiboChatDesk"
  WScript.Quit 1
End If
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = base
sh.Run """" & py & """ """ & script & """", 0, False
