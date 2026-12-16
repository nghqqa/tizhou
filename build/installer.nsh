; 自定义 NSIS 安装前清理：
; 1.0.62 / 1.0.63 曾将 node_modules/@capacitor/*（含 Android Gradle 编译产物）误打入 app.asar.unpacked，
; 覆盖升级时旧版卸载器在 un.atomicRMDir 中把深层文件 Rename 到更长的 $PLUGINSDIR\old-install，
; 会触发 Win32 MAX_PATH（260 字符）溢出并被 installUtil.nsh 误报为「无法关闭」。
; 此处在停止旧进程后、执行 uninstallOldVersion 之前预先清理历史 @capacitor 目录，保障老版本可无感自动升级。

; 覆盖 customCheckAppRunning 时，allowOnlyOneInstallerInstance.nsh 会跳过自带的 getProcessInfo.nsh 与 Var pid，这里显式补齐
!include "getProcessInfo.nsh"
Var pid

!ifndef BUILD_UNINSTALLER
  Function cleanLegacyCapacitorDir
    Exch $R0
    Push $R1
    Push $0

    StrCmp $R0 "" doneClean
    ; 剥离可能存在的多余末尾反斜杠，确保 \\?\ 长路径拼接有效
    loopTrimSlash:
      StrCmp $R0 "" doneClean
      StrCpy $0 $R0 1 -1
      StrCmp $0 "\" 0 doneTrimSlash
      StrCpy $R0 $R0 -1
      Goto loopTrimSlash
    doneTrimSlash:

    StrCpy $R1 "$R0\resources\app.asar.unpacked\node_modules\@capacitor"
    IfFileExists "$R1\*.*" 0 doneClean
      DetailPrint "Removing legacy Capacitor cache in $R0..."
      RMDir /r "$R1"
      ; 若旧安装路径本身较深导致内部路径 >= 260 字符而普通 RMDir 无法删净，改走 \\?\ 长路径删除
      IfFileExists "$R1\*.*" 0 removeEmptyParents
        nsExec::Exec `"$SYSDIR\cmd.exe" /C rmdir /s /q "\\?\$R1"`
        Pop $0
      removeEmptyParents:
      RMDir "$R0\resources\app.asar.unpacked\node_modules"
      RMDir "$R0\resources\app.asar.unpacked"

    doneClean:
    Pop $0
    Pop $R1
    Pop $R0
  FunctionEnd

  !macro cleanLegacyCapacitorByRegKey ROOT_KEY SUB_KEY
    Push $R0
    Push $R1
    StrCpy $R0 ""
    !insertmacro readReg $R0 "${ROOT_KEY}" "${SUB_KEY}" InstallLocation
    ${if} $R0 != ""
      Push $R0
      Call cleanLegacyCapacitorDir
    ${endif}
    StrCpy $R1 ""
    !insertmacro readReg $R1 "${ROOT_KEY}" "${SUB_KEY}" UninstallString
    ${if} $R1 != ""
      !insertmacro GetInQuotes $R0 "$R1"
      ${if} $R0 != ""
        Push $R0
        Call GetFileParent
        Call cleanLegacyCapacitorDir
      ${endif}
    ${endif}
    Pop $R1
    Pop $R0
  !macroend

  !macro cleanLegacyCapacitorFromReg ROOT_KEY
    !insertmacro cleanLegacyCapacitorByRegKey "${ROOT_KEY}" "${INSTALL_REGISTRY_KEY}"
    !ifdef UNINSTALL_REGISTRY_KEY
      ${if} "${UNINSTALL_REGISTRY_KEY}" != "${INSTALL_REGISTRY_KEY}"
        !insertmacro cleanLegacyCapacitorByRegKey "${ROOT_KEY}" "${UNINSTALL_REGISTRY_KEY}"
      ${endif}
    !endif
    !ifdef UNINSTALL_REGISTRY_KEY_2
      !insertmacro cleanLegacyCapacitorByRegKey "${ROOT_KEY}" "${UNINSTALL_REGISTRY_KEY_2}"
    !endif
  !macroend

  !macro cleanLegacyCapacitorCache
    ${if} "$INSTDIR" != ""
      Push "$INSTDIR"
      Call cleanLegacyCapacitorDir
    ${endif}
    !insertmacro cleanLegacyCapacitorFromReg SHELL_CONTEXT
    ${if} $installMode == "all"
      !insertmacro cleanLegacyCapacitorFromReg HKEY_CURRENT_USER
    ${endif}
  !macroend
!endif

!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !ifndef BUILD_UNINSTALLER
    !insertmacro cleanLegacyCapacitorCache
  !endif
!macroend
