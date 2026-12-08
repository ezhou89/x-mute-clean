# Security Policy

## Supported versions

Only the latest commit on `master` (the default branch) is supported.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability
reporting on this repository: open the **Security** tab and choose
**Report a vulnerability**. Please do not open a public issue for security
problems.

Reports are handled on a best-effort basis.

## Token storage

x-mute stores your X OAuth tokens locally in its SQLite database, `state.db`
(or the path set by `X_MUTE_DB`). On POSIX systems (Linux, macOS), it sets
`state.db` and SQLite's `-wal` and `-shm` sidecar files to owner-only
permissions (`0600`). On Windows, POSIX permissions are not supported, so
rely on your Windows user account's file permissions instead.
