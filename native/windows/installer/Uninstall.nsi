; SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
; SPDX-License-Identifier: LicenseRef-Proprietary

Unicode true
Name "Nerva Connector"
OutFile "${CONTAINER}"
RequestExecutionLevel user
SetCompressor zlib
CRCCheck force
Icon "${ICON}"
UninstallIcon "${ICON}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "Nerva Connector"
VIAddVersionKey /LANG=1033 "FileDescription" "Nerva Connector Uninstaller"
VIAddVersionKey /LANG=1033 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "Dacely"

!include "LogicLib.nsh"
!uninstfinalize "${FINALIZE}" = 0

UninstPage uninstConfirm
UninstPage instfiles
UninstallText "Remove Nerva Connector's program files and shortcuts. Your account link and settings are kept. To unlink this computer, open Nerva Connector and run /logout before uninstalling."

Section
    WriteUninstaller "$INSTDIR\Uninstall Nerva Connector.exe"
SectionEnd

Function un.onInit
    SetShellVarContext current
    SetRegView 64
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NervaConnector" "InstallLocation"
    ${If} $0 != $INSTDIR
        MessageBox MB_OK|MB_ICONSTOP "This uninstaller is not in the registered Nerva Connector folder. Use Settings, Apps to remove the current installation." /SD IDOK
        SetErrorLevel 1
        Abort
    ${EndIf}
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
    IntOp $1 $0 & 0x400
    ${If} $0 == -1
    ${OrIf} $1 != 0
        MessageBox MB_OK|MB_ICONSTOP "The installation folder is unavailable or has been replaced by a link." /SD IDOK
        SetErrorLevel 1
        Abort
    ${EndIf}
FunctionEnd

Function un.StopConnector
    System::Call 'kernel32::OpenEventW(i 2, i 0, w "Local\NervaConnector.Quit") p.r0'
    ${If} $0 != 0
        System::Call 'kernel32::SetEvent(p r0)'
        System::Call 'kernel32::CloseHandle(p r0)'
    ${EndIf}
    System::Call 'kernel32::OpenMutexW(i 0x100001, i 0, w "Local\NervaConnector.Supervisor") p.r0 ?e'
    Pop $1
    ${If} $0 == 0
        ${If} $1 == 2
            Goto programs
        ${EndIf}
        Goto failed
    ${EndIf}
    System::Call 'kernel32::WaitForSingleObject(p r0, i 30000) i.r1'
    ${If} $1 == 0
    ${OrIf} $1 == 128
        System::Call 'kernel32::ReleaseMutex(p r0)'
        System::Call 'kernel32::CloseHandle(p r0)'
        Goto programs
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
    Goto failed
programs:
    Call un.AwaitPrograms
    Pop $0
    ${If} $0 == 1
        Return
    ${EndIf}
failed:
    MessageBox MB_OK|MB_ICONSTOP "Nerva Connector is still running. Quit it from the notification area and try again." /SD IDOK
    SetErrorLevel 1
    Abort
FunctionEnd

; The supervisor's mutex is released as its thread ends, before its process has exited, and the connector and helpers
; it started can outlive it briefly. Their program files stay in use until they exit, so before any file is deleted
; this waits up to 30 seconds for every process whose program file lies in $INSTDIR, other than this one, to exit.
; Pushes 1 when none is left running and 0 when one still runs or the processes cannot be listed.
Function un.AwaitPrograms
    System::Call 'kernel32::GetLongPathNameW(w "$INSTDIR", w .r9, i ${NSIS_MAX_STRLEN}) i.r1'
    ${If} $1 == 0
    ${OrIf} $1 >= ${NSIS_MAX_STRLEN}
        StrCpy $9 $INSTDIR
    ${EndIf}
    StrCpy $9 "$9\"
    StrLen $8 $9
    System::Call 'kernel32::GetCurrentProcessId() i.r7'
    System::Call 'kernel32::GetTickCount() i.r6'
    System::Alloc 262144
    Pop $5
    StrCpy $0 0
scan:
    System::Call 'kernel32::K32EnumProcesses(p r5, i 262144, *i 0 r4) i.r1'
    ${If} $1 == 0
    ${OrIf} $4 >= 262144
        Goto finished
    ${EndIf}
    StrCpy $R9 0
    StrCpy $3 0
    ${DoWhile} $3 < $4
        IntPtrOp $2 $5 + $3
        System::Call '*$2(i .r2)'
        IntOp $3 $3 + 4
        ${If} $2 == 0
        ${OrIf} $2 == $7
            ${Continue}
        ${EndIf}
        System::Call 'kernel32::OpenProcess(i 0x101000, i 0, i r2) p.r2'
        ${If} $2 == 0
            ${Continue}
        ${EndIf}
        System::Call 'kernel32::QueryFullProcessImageNameW(p r2, i 0, w .R1, *i ${NSIS_MAX_STRLEN} R2) i.r1'
        StrCpy $R1 $R1 $8
        ${If} $1 != 0
        ${AndIf} $R1 == $9
            System::Call 'kernel32::WaitForSingleObject(p r2, i 0) i.r1'
            ${If} $1 != 0
                System::Call 'kernel32::GetTickCount() i.r1'
                IntOp $1 $1 - $6
                IntOp $1 30000 - $1
                ${If} $1 < 0
                    StrCpy $1 0
                ${EndIf}
                System::Call 'kernel32::WaitForSingleObject(p r2, i r1) i.r1'
                ${If} $1 != 0
                    System::Call 'kernel32::CloseHandle(p r2)'
                    Goto finished
                ${EndIf}
                StrCpy $R9 1
            ${EndIf}
        ${EndIf}
        System::Call 'kernel32::CloseHandle(p r2)'
    ${Loop}
    ${If} $R9 == 1
        Goto scan
    ${EndIf}
    StrCpy $0 1
finished:
    System::Free $5
    Push $0
FunctionEnd

Section "Uninstall"
    Call un.StopConnector
    ClearErrors
    !include "${FILES}"
    Delete "$INSTDIR\.nerva-connector-installation"
    IfErrors failed
    Delete "$INSTDIR\Uninstall Nerva Connector.exe"
    IfErrors failed
    Delete "$SMPROGRAMS\Nerva Connector.lnk"
    Delete "$DESKTOP\Nerva Connector.lnk"
    Delete "$SMSTARTUP\Nerva Connector.lnk"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Nerva Connector"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NervaConnector"
    RMDir "$INSTDIR"
    SetErrorLevel 0
    Goto done
failed:
    MessageBox MB_OK|MB_ICONSTOP "Some program files could not be removed. Close Nerva Connector and check that this folder is writable, then try again." /SD IDOK
    SetErrorLevel 1
done:
SectionEnd
