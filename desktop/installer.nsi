Unicode True
!include "MUI2.nsh"
Name "WeiboChatDesk"
OutFile "out\WeiboChatDesk-${VERSION}-Preview-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\WeiboChatDesk"
RequestExecutionLevel user
SetCompressor /SOLID lzma
Icon "icons\icon.ico"
!define MUI_ICON "icons\icon.ico"
!define MUI_UNICON "icons\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\WeiboChatDesk.exe"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!define APPKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\WeiboChatDesk"
Section
  SetOutPath "$INSTDIR"
  File /r "out\WeiboChatDesk\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\WeiboChatDesk.lnk" "$INSTDIR\WeiboChatDesk.exe"
  CreateShortcut "$SMPROGRAMS\WeiboChatDesk Demo.lnk" "$INSTDIR\WeiboChatDesk-Demo.exe"
  CreateShortcut "$DESKTOP\WeiboChatDesk.lnk" "$INSTDIR\WeiboChatDesk.exe"
  WriteRegStr HKCU "${APPKEY}" "DisplayName" "WeiboChatDesk Desktop Preview"
  WriteRegStr HKCU "${APPKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${APPKEY}" "DisplayIcon" "$INSTDIR\WeiboChatDesk.exe"
  WriteRegStr HKCU "${APPKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd
Section "Uninstall"
  StrCmp "$INSTDIR" "$LOCALAPPDATA\Programs\WeiboChatDesk" +2
  Abort
  Delete "$SMPROGRAMS\WeiboChatDesk.lnk"
  Delete "$SMPROGRAMS\WeiboChatDesk Demo.lnk"
  Delete "$INSTDIR\WeiboChatDesk-Demo.exe"
  Delete "$DESKTOP\WeiboChatDesk.lnk"
  Delete "$INSTDIR\WeiboChatDesk.exe"
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$INSTDIR\demo-config.json"
  Delete "$INSTDIR\LICENSE"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\backend"
  RMDir /r "$INSTDIR\weibo_im"
  RMDir /r "$INSTDIR\frontend"
  RMDir /r "$INSTDIR\desktop"
  RMDir /r "$INSTDIR\scripts"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${APPKEY}"
SectionEnd
