Unicode True
!include "MUI2.nsh"
!include "LogicLib.nsh"
!define APPKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\WeiboChatDesk"
!define PREFS "Software\WeiboChatDesk\Desktop"
!define BASE "$LOCALAPPDATA\app.weibochatdesk.desktop"
Name "WeiboChatDesk"
!ifdef NATIVE
!define OUTPUT "out\rust"
OutFile "out\rust\WeiboChatDesk-${VERSION}-Native-Offline-x64.exe"
!else ifdef COMPACT
!define OUTPUT "out\compact"
OutFile "out\compact\WeiboChatDesk-${VERSION}-Preview-Offline-x64.exe"
!else
!define OUTPUT "out"
OutFile "out\WeiboChatDesk-${VERSION}-Preview-x64.exe"
!endif
InstallDir "$LOCALAPPDATA\Programs\WeiboChatDesk"
InstallDirRegKey HKCU "${PREFS}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
Icon "icons\icon.ico"
Var DataDir
Var Previous
Var DeleteCurrent
!define MUI_ICON "icons\icon.ico"
!define MUI_UNICON "icons\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\WeiboChatDesk.exe"
!insertmacro MUI_PAGE_WELCOME
!define MUI_DIRECTORYPAGE_TEXT_TOP "请选择独立的程序目录。升级时默认沿用上次的位置。安装前请先从托盘退出程序，并关闭离线演示。"
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckInstall
!insertmacro MUI_PAGE_DIRECTORY
!define MUI_PAGE_HEADER_TEXT "选择聊天数据目录"
!define MUI_PAGE_HEADER_SUBTEXT "聊天记录、图片、视频和登录状态按账号保存。"
!define MUI_DIRECTORYPAGE_VARIABLE $DataDir
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "聊天数据目录"
!define MUI_DIRECTORYPAGE_TEXT_TOP "保留当前目录即可继续使用已有记录。迁移时请选择空间充足的空文件夹，安装程序将复制并校验数据，在原位置保留备份。请勿选择程序目录或其子目录。"
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckData
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ReadRegStr $DataDir HKCU "${PREFS}" "DataDir"
  StrCmp $DataDir "" 0 +2
  StrCpy $DataDir "${BASE}"
  StrCpy $Previous $DataDir
FunctionEnd

Function CheckInstall
  IfFileExists "$INSTDIR\*.*" 0 ok
  IfFileExists "$INSTDIR\WeiboChatDesk.exe" 0 checkEmpty
  IfFileExists "$INSTDIR\native.exe" +2
  IfFileExists "$INSTDIR\desktop\service.py" 0 checkEmpty
  IfFileExists "$INSTDIR\Uninstall.exe" ok checkEmpty
checkEmpty:
  FindFirst $0 $1 "$INSTDIR\*.*"
loop:
  StrCmp $1 "" done
  StrCmp $1 "." next
  StrCmp $1 ".." next
  FindClose $0
  MessageBox MB_ICONEXCLAMATION|MB_OK "请使用空文件夹或原安装目录，避免覆盖其他文件。" /SD IDOK
  Abort
next:
  FindNext $0 $1
  Goto loop
done:
  FindClose $0
ok:
FunctionEnd

Function CheckData
  StrCmp $DataDir $INSTDIR invalid
  StrCpy $2 "$INSTDIR\"
  StrCpy $3 "$DataDir\"
  StrLen $0 $2
  StrCpy $1 $3 $0
  StrCmp $1 $2 invalid
  StrLen $0 $3
  StrCpy $1 $2 $0
  StrCmp $1 $3 invalid
  StrCmp $DataDir $Previous done
  StrCmp $DataDir "${BASE}" done
  IfFileExists "$DataDir\*.*" 0 done
  FindFirst $0 $1 "$DataDir\*.*"
loop:
  StrCmp $1 "" close
  StrCmp $1 "." next
  StrCmp $1 ".." next
  FindClose $0
invalid:
  MessageBox MB_ICONEXCLAMATION|MB_OK "请为聊天数据选择单独的空文件夹，或保留上次的数据目录。" /SD IDOK
  Abort
next:
  FindNext $0 $1
  Goto loop
close:
  FindClose $0
done:
FunctionEnd

Section
  Call CheckInstall
  Call CheckData
  SetOutPath "$INSTDIR"
  File /r "${OUTPUT}\WeiboChatDesk\*"
  DetailPrint "正在校验聊天数据目录，请稍候…"
  nsExec::ExecToStack '"$INSTDIR\storage.exe" configure "${BASE}" "$DataDir"'
  Pop $0
  Pop $1
  StrCmp $0 "0" ready
  DetailPrint "数据目录设置失败：$1"
  MessageBox MB_ICONSTOP|MB_OK "数据目录设置失败（storage.exe 退出码 $0）。$\r$\n$1$\r$\n$\r$\n请退出桌面版和演示窗口，检查磁盘空间、写入权限和目录是否重叠，再重新安装。原数据路径保持不变。" /SD IDOK
  Abort
ready:
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\WeiboChatDesk Demo.lnk" "$INSTDIR\WeiboChatDesk.exe" "--demo"
  CreateShortcut "$SMPROGRAMS\WeiboChatDesk.lnk" "$INSTDIR\WeiboChatDesk.exe"
  CreateShortcut "$DESKTOP\WeiboChatDesk.lnk" "$INSTDIR\WeiboChatDesk.exe"
  WriteRegStr HKCU "${PREFS}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${PREFS}" "DataDir" "$DataDir"
  WriteRegStr HKCU "${APPKEY}" "InstallLocation" "$INSTDIR"
!ifdef NATIVE
  WriteRegStr HKCU "${APPKEY}" "DisplayName" "WeiboChatDesk Desktop"
!else
  WriteRegStr HKCU "${APPKEY}" "DisplayName" "WeiboChatDesk Desktop Preview"
!endif
  WriteRegStr HKCU "${APPKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${APPKEY}" "DisplayIcon" "$INSTDIR\WeiboChatDesk.exe"
  WriteRegStr HKCU "${APPKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd

Section "Uninstall"
  IfFileExists "$INSTDIR\storage.exe" +2
  Abort
  IfFileExists "$INSTDIR\WeiboChatDesk.exe" +2
  Abort
  ReadRegStr $0 HKCU "${APPKEY}" "InstallLocation"
  StrCmp $INSTDIR $0 0 files
  ReadRegStr $DataDir HKCU "${PREFS}" "DataDir"
  StrCpy $DeleteCurrent "0"
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON1 "是否保留所有账号的聊天记录、缓存和登录状态？$\r$\n$DataDir$\r$\n$\r$\n推荐选择「是」。历史迁移备份默认保留，可在随后单独选择是否清理。" /SD IDYES IDYES current_decided
  MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "永久删除当前数据目录下的所有账号记录、缓存和登录状态？此操作无法撤销。$\r$\n$DataDir" /SD IDNO IDNO current_decided
  StrCpy $DeleteCurrent "1"
current_decided:
  ; 历史迁移备份：独立选项，默认保留；静默卸载直接跳过，绝不隐式删除。
  IfSilent backups_done
  nsExec::ExecToStack '"$INSTDIR\storage.exe" backups-info "${BASE}" "$DataDir"'
  Pop $0
  Pop $1
  StrCmp $0 "0" backup_info_ok
  DetailPrint "检查历史备份失败：$1"
  MessageBox MB_OK|MB_ICONEXCLAMATION "无法检查历史迁移备份（storage.exe 退出码 $0）：$\r$\n$1$\r$\n$\r$\n不会自动删除任何历史备份，卸载将继续；如无法确认归属请手动检查。" /SD IDOK
  Goto backups_done
backup_info_ok:
  MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "以下历史迁移备份可被清理（仅清理已验证归属的备份）：$\r$\n$1$\r$\n$\r$\n备份可能包含聊天记录及登录状态。是否永久删除这些已确认归属的备份？$\r$\n默认保留，选择「否」不会删除任何备份。" /SD IDNO IDYES purge_backups
  Goto backups_done
purge_backups:
  nsExec::ExecToStack '"$INSTDIR\storage.exe" purge-backups "${BASE}" "$DataDir"'
  Pop $0
  Pop $1
  StrCmp $0 "0" backups_done
  DetailPrint "清除历史备份失败：$1"
  MessageBox MB_OK|MB_ICONSTOP "历史迁移备份清理失败（storage.exe 退出码 $0）：$\r$\n$1$\r$\n$\r$\n请确认备份未被占用后重试。" /SD IDOK
  Abort
backups_done:
  StrCmp $DeleteCurrent "1" 0 current_done
  nsExec::ExecToStack '"$INSTDIR\storage.exe" purge "${BASE}" "$DataDir"'
  Pop $0
  Pop $1
  StrCmp $0 "0" purge_ok
  DetailPrint "清除数据失败：$1"
  MessageBox MB_OK|MB_ICONSTOP "数据目录清理失败（storage.exe 退出码 $0）：$\r$\n$1$\r$\n$\r$\n数据目录正在使用、部分文件被占用或校验失败。请退出程序并确认磁盘可用后重试。" /SD IDOK
  Abort
purge_ok:
  DeleteRegValue HKCU "${PREFS}" "DataDir"
current_done:
  Delete "$SMPROGRAMS\WeiboChatDesk.lnk"
  Delete "$SMPROGRAMS\WeiboChatDesk Demo.lnk"
  Delete "$DESKTOP\WeiboChatDesk.lnk"
  DeleteRegKey HKCU "${APPKEY}"
files:
  !include "${OUTPUT}\remove-files.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
