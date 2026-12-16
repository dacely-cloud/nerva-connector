// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** Both POSIX entry points enforce the protected installation policy before staging or executing a runtime. */
export class ConnectorInstallerPaths {
    /**
     * The caller supplies fail(); these bounded checks create no directories and grant no sticky-ancestor exception.
     *
     * @remarks
     * Every existing folder on the path must belong to root or the installing account, and only its
     * owner may write to it. Group write is accepted only when the folder belongs to the installing
     * account and its group is that account's Linux user private group, the rule `LinuxPrivateGroup`
     * applies at run time: the account's primary group, one local `/etc/group` entry named after the
     * account with no other member, and no other local account using it as a primary group. Debian
     * and Ubuntu create `~/.local` and `~/.local/share` as mode 775 in such a group. World-writable
     * folders are always refused.
     */
    public static definitions(): readonly string[] {
        return [
            'uid=$(id -u)',
            'private_group() {',
            '  [ "$1" = "$(id -g)" ] || return 1',
            '  LC_ALL=C awk -F: -v uid="$uid" -v gid="$1" \'',
            '    $0 == "" || /^#/ { next }',
            '    /^[+-]/ || $3 !~ /^[0-9]+$/ { bad = 1; exit }',
            '    FILENAME == "/etc/passwd" && (NF != 7 || $4 !~ /^[0-9]+$/) { bad = 1; exit }',
            '    FILENAME == "/etc/passwd" && $3 == uid { names[$1] = 1; owned++; if ($4 != gid || $1 == "") bad = 1; next }',
            '    FILENAME == "/etc/passwd" && $4 == gid { bad = 1; exit }',
            '    FILENAME == "/etc/group" && NF != 4 { bad = 1; exit }',
            '    FILENAME == "/etc/group" && $3 == gid {',
            '      groups++; if ($1 == "" || !($1 in names)) bad = 1',
            '      count = split($4, members, ",")',
            '      for (i = 1; i <= count; i++) if (members[i] != "" && !(members[i] in names)) bad = 1',
            '    }',
            '    END { exit (bad || owned == 0 || groups != 1) }',
            "  ' /etc/passwd /etc/group",
            '}',
            'ancestry() {',
            '  ancestor=$1; depth=0',
            '  case "$ancestor" in /*) ;; *) fail "Use an absolute installation directory" ;; esac',
            '  case "$ancestor/" in *//*) fail "Use a canonical directory" ;; */./*|*/../*) fail "Use a canonical directory" ;; esac',
            '  [ "${#ancestor}" -le 4096 ] || fail "Installation path is too long"',
            '  clean=$(printf %s "$ancestor" | LC_ALL=C tr -d "[:cntrl:]")',
            '  [ "$clean" = "$ancestor" ] || fail "Invalid installation path"',
            '  while :; do',
            '    [ "$depth" -lt 64 ] || fail "Installation ancestry is too deep"; depth=$((depth+1))',
            '    [ ! -L "$ancestor" ] || fail "Symlink installation ancestry is refused: $ancestor"',
            '    if [ -e "$ancestor" ]; then',
            '      [ -d "$ancestor" ] || fail "Installation ancestry is not a directory: $ancestor"',
            '      owner=$(stat -c %u -- "$ancestor"); mode=$(stat -c %a -- "$ancestor")',
            '      [ "$owner" = 0 ] || [ "$owner" = "$uid" ] || fail "Foreign installation owner: another account owns $ancestor"',
            '      if [ "$((0$mode & 022))" -ne 0 ]; then',
            '        { [ "$((0$mode & 002))" -eq 0 ] && [ "$owner" = "$uid" ] && private_group "$(stat -c %g -- "$ancestor")"; } ||',
            '          fail "Writable installation ancestry is refused: other accounts can change $ancestor. Remove their write access with chmod go-w, or choose another folder"',
            '      fi',
            '    fi',
            '    [ "$ancestor" != / ] || break; ancestor=$(dirname -- "$ancestor")',
            '  done',
            '}',
        ];
    }
}
