; FastAI installer hooks.
; %LOCALAPPDATA%\FastAI is the DATA folder (models, chats, keys). The program must
; live elsewhere, so the uninstaller can never touch user data.

!macro NSIS_HOOK_PREINSTALL
  ${If} $INSTDIR == "$LOCALAPPDATA\${PRODUCTNAME}"
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCTNAME}"
    SetOutPath $INSTDIR
  ${EndIf}
  ; Program files that version 0.1.0 put into the data folder.
  Delete "$LOCALAPPDATA\${PRODUCTNAME}\app.exe"
  Delete "$LOCALAPPDATA\${PRODUCTNAME}\uninstall.exe"
!macroend
