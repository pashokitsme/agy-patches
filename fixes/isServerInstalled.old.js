async function isServerInstalled(distro, version) {
    try {
        await execWsl(wslShellArgs(distro, `test -x "${serverBinaryPath(version)}"`));
        return true;
    }
    catch {
        return false;
    }
}
