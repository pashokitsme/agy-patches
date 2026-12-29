// Hook inserted into dist/utils.js after `await win.loadURL(url);` in
// invokeWindowLoadUrl. Applies custom fonts on initial load and re-applies
// them on every did-finish-load so reloads (Cmd+R) do not wipe the styles.
async function invokeWindowLoadUrl(win, url) {
    try {
        await win.loadURL(url);
        try { require("./customFonts").applyToWindow(win); } catch { /* custom fonts are best-effort */ }
        try {
            const wc = win.webContents;
            if (wc && !wc.__customFontsHooked) {
                wc.__customFontsHooked = true;
                wc.on("did-finish-load", () => { try { require("./customFonts").applyToWindow(win); } catch {} });
            }
        } catch {}
    }
    catch (err) {
        const errObj = err;
        if (errObj?.code === 'ERR_ABORTED' ||
            errObj?.errno === -3 ||
            win.isDestroyed?.() ||
            getHubWebContents(win)?.isDestroyed?.()) {
            return;
        }
        console.warn(`[HubWindow] loadURL failed for ${(0, authBootstrap_1.redactUrlTokens)(url)}: ${err?.message ?? String(err)}`);
    }
}
