async function isServerInstalled(distro, version) {
    const args = wslShellArgs(distro, `test -x "${serverBinaryPath(version)}"`);
    const runCheck = () => new Promise((resolve, reject) => {
        child_process_1.execFile(exports.WSL_EXE, args, { encoding: 'buffer', timeout: 30000 }, (err, stdout, stderr) => (err ? reject(err) : resolve(stdout)));
    });
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            await runCheck();
            return true;
        }
        catch (err) {
            const e = err;
            // Exit code 1 with empty stderr is a clean `test -x` miss (file absent
            // or not executable). Anything else (wsl.exe/VM hiccup, timeout,
            // spawn error) is transient: retry, then verify over the UNC share.
            const cleanMiss = e.code === 1 && !e.killed && !(e.stderr && e.stderr.length);
            console.log(`[WSL] isServerInstalled attempt ${attempt} failed (code=${e.code} killed=${e.killed}): ${String(e.message).slice(0, 200)}`);
            if (cleanMiss && attempt >= 2) {
                return false;
            }
            if (attempt < 2) {
                await new Promise((r) => setTimeout(r, 2000));
            }
        }
    }
    // wsl.exe --exec failed twice with a non-clean error. Verify the binary over
    // the distro's UNC share instead (bypasses wsl.exe; the exec bit is not
    // reliably reported there, so check existence and size).
    try {
        const home = await getDistroHome(distro);
        const unc = distroToWindowsPath(`${home}/.antigravity-server/bin/${version}/language_server`, distro);
        const st = fs.statSync(unc);
        if (st.isFile() && st.size > 0) {
            console.log(`[WSL] isServerInstalled: ${unc} exists (${st.size} bytes) despite wsl.exe errors; treating as installed`);
            return true;
        }
    }
    catch {
        // UNC fallback unavailable; treat as not installed.
    }
    return false;
}
