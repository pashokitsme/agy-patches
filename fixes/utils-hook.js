// Hook for dist/utils.js - injects global font fallback and icon sizing
const hook = `
        try {
            const wc = win.webContents;
            wc.executeJavaScript("var s=document.createElement('style');s.id='global-font-fallback';s.textContent='span.truncate.inline-block.truncate.text-left.w-full { font-size: 8px; } @font-face { font-family \\"NerdSymbols\\"; src: local(\\"Symbols Nerd Font Mono\\"); unicode-range: U+E000-F8FF, U+F0000-FFFFD, U+100000-10FFFF; } * { font-family: \\"Google Sans Flex\\", \\"Google Sans\\", system-ui, -apple-system, \\"Segoe UI\\", Roboto, sans-serif, NerdSymbols !important; }';document.head.appendChild(s);");
        } catch {}
`;

import * as fs from "node:fs";
import { parseAsar, readFileFromAsar, repackAsar } from "../lib/asar.ts";

const p = "/Applications/Antigravity.app/Contents/Resources/app.asar";
const data = fs.readFileSync(p);
const parsed = parseAsar(data);
const utils = readFileFromAsar(data, parsed, "dist/utils.js").toString("utf8");

const oldHook = `        try {
            const wc = win.webContents;
            wc.executeJavaScript("var s=document.createElement('style');s.id='global-font-fallback';s.textContent='span.truncate.inline-block.truncate.text-left.w-full { font-size: 8px; } @font-face { font-family \\"NerdSymbols\\"; src: local(\\"Symbols Nerd Font Mono\\"); unicode-range: U+E000-F8FF, U+F0000-FFFFD, U+100000-10FFFF; } * { font-family: \\"Google Sans Flex\\", \\"Google Sans\\", system-ui, -apple-system, \\"Segoe UI\\", Roboto, sans-serif, NerdSymbols !important; }';document.head.appendChild(s);");
        } catch {}`;

if (!utils.includes(oldHook)) {
    console.error("old hook not found");
    process.exit(1);
}

const fixed = utils.replace(oldHook, hook);
const res = repackAsar(data, new Map([["dist/utils.js", Buffer.from(fixed)]]), new Map());
fs.writeFileSync(p, Buffer.from(res));
console.log("utils.js hook updated with proper escaping");