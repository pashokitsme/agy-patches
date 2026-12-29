import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const customFonts = require("../fixes/customFonts.js");
const {
  applyToWindow,
  buildCustomFontsCss,
  buildFontStack,
  buildInjectionScript,
  configCacheKey,
  loadFontsConfig,
  mergeFonts,
  parseFontsConfig,
  _resetState,
} = customFonts;

beforeEach(() => _resetState());
afterEach(() => _resetState());

function tempHome(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-fonts-")));
}

function fakeDocument() {
  const styles = new Map<string, { id: string; textContent: string }>();
  const append = (style: { id: string; textContent: string }) => styles.set(style.id, style);
  const document = {
    head: { appendChild: append },
    documentElement: { appendChild: append },
    getElementById: (id: string) => styles.get(id) ?? null,
    createElement: () => ({ id: "", textContent: "" }),
  };
  return { document, styles };
}

function matchingIds(html: string, selector: string): string[] {
  const ids: string[] = [];
  const rewriter = new HTMLRewriter().on(selector, {
    element(element) {
      const id = element.getAttribute("id");
      if (id !== null) ids.push(id);
    },
  });
  rewriter.transform(html);
  return ids;
}

describe("custom fonts config", () => {
  test("empty config uses the built-in NerdFallback defaults", () => {
    const { fonts, warnings } = parseFontsConfig({});
    expect(warnings).toHaveLength(0);
    expect(fonts.iconFallback).toEqual({
      enabled: true,
      local: ["SymbolsNFM", "Symbols Nerd Font Mono"],
      unicodeRange: "U+E000-F8FF, U+F0000-FFFFD, U+100000-10FFFF",
      sizeAdjust: "62%",
      ascentOverride: "95%",
      descentOverride: "15%",
    });
    const css = buildCustomFontsCss(fonts);
    expect(css).toContain('@font-face { font-family: "NerdFallback";');
    expect(css).toContain('src: local("SymbolsNFM"), local("Symbols Nerd Font Mono")');
    expect(css).toContain("size-adjust: 62%");
    expect(css).toContain("ascent-override: 95%");
    expect(css).toContain("descent-override: 15%");
  });

  test("configurable local sources, ranges and metrics are honored", () => {
    const { fonts } = parseFontsConfig({
      iconFallback: {
        enabled: true,
        local: ["CustomNerd", "Symbols Nerd Font Mono"],
        unicodeRange: "U+E000-F8FF,U+1F300-1F5FF",
        sizeAdjust: "70%",
        ascentOverride: "90%",
        descentOverride: "10%",
      },
    });
    const face = buildCustomFontsCss(fonts).split("\n")[0];
    expect(face).toContain('local("CustomNerd"), local("Symbols Nerd Font Mono")');
    expect(face).toContain("unicode-range: U+E000-F8FF,U+1F300-1F5FF");
    expect(face).toContain("size-adjust: 70%");
    expect(face).toContain("ascent-override: 90%");
    expect(face).toContain("descent-override: 10%");
  });

  test("Cascadia 85% iconFallback overrides the built-in default", () => {
    const { fonts } = parseFontsConfig({
      iconFallback: {
        local: ["SymbolsNFM", "CascadiaMonoNF-Regular", "Cascadia Mono NF"],
        sizeAdjust: "85%",
      },
    });
    expect(fonts.iconFallback.sizeAdjust).toBe("85%");
    const face = buildCustomFontsCss(fonts).split("\n")[0];
    expect(face).toContain('local("SymbolsNFM")');
    expect(face).toContain('local("CascadiaMonoNF-Regular")');
    expect(face).toContain("size-adjust: 85%");
    expect(face).not.toContain("size-adjust: 62%");
  });

  test("a single local string is accepted without losing the second default source", () => {
    const { fonts } = parseFontsConfig({ iconFallback: { local: "CustomNerd" } });
    expect(fonts.iconFallback.local).toBe("CustomNerd");
    const face = buildCustomFontsCss(fonts).split("\n")[0];
    expect(face).toContain('src: local("CustomNerd"), local("Symbols Nerd Font Mono")');
  });

  test("malformed iconFallback fields fall back independently", () => {
    const { fonts, warnings } = parseFontsConfig({
      iconFallback: {
        enabled: "yes",
        local: ["bad!!"],
        unicodeRange: "not-a-range",
        sizeAdjust: "900%",
        ascentOverride: "bad",
        descentOverride: "-2%",
      },
    });
    expect(fonts.iconFallback.enabled).toBe(true);
    expect(fonts.iconFallback.local).toEqual(["SymbolsNFM", "Symbols Nerd Font Mono"]);
    expect(fonts.iconFallback.unicodeRange).toBe("U+E000-F8FF, U+F0000-FFFFD, U+100000-10FFFF");
    expect(fonts.iconFallback.sizeAdjust).toBe("62%");
    expect(fonts.iconFallback.ascentOverride).toBe("95%");
    expect(fonts.iconFallback.descentOverride).toBe("15%");
    expect(warnings.length).toBeGreaterThanOrEqual(6);
  });

  test("legacy ui/mono settings and overrides remain supported", () => {
    const config = {
      ui: { family: ["Inter"], fallback: ["Arial"] },
      mono: { family: ["JetBrains Mono"] },
      overrides: [
        { alias: "Noto Emoji", local: "Noto Color Emoji", priority: "beforePrimary" },
        { alias: "Fira Code", local: "Fira Code", priority: "afterPrimary" },
      ],
    };
    const ui = buildFontStack("ui", config);
    const mono = buildFontStack("mono", config);
    expect(ui.slice(0, 6)).toEqual(["Noto Emoji", "Inter", "Google Sans Flex", "Google Sans", "Fira Code", "Arial"]);
    expect(ui.at(-1)).toBe("NerdFallback");
    expect(mono).toContain("JetBrains Mono");
    expect(mono.at(-1)).toBe("NerdFallback");
    expect(ui).not.toContain("Symbols Nerd Font Mono");
    const normalized = parseFontsConfig(config).fonts;
    const css = buildCustomFontsCss(normalized);
    expect(css).toContain('font-family: "Noto Emoji"');
    expect(css).toContain('font-family: "Fira Code"');
  });

  test("mergeFonts preserves theme values and lets user fields win", () => {
    const merged = mergeFonts(
      { iconFallback: { sizeAdjust: "70%" }, uiFamily: ["ThemeFont"], mono: { family: ["ThemeMono"] } },
      { iconFallback: { descentOverride: "20%" }, uiFamily: ["UserFont"] },
    );
    expect(merged.iconFallback.sizeAdjust).toBe("70%");
    expect(merged.iconFallback.descentOverride).toBe("20%");
    expect(merged.uiFamily).toEqual(["UserFont"]);
    expect(merged.mono.family).toEqual(["ThemeMono"]);
  });

  test("loadFontsConfig merges settings, config and theme JSONC without writing them", () => {
    const home = tempHome();
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.mkdirSync(path.join(home, ".gemini", "themes"), { recursive: true });
    const settings = '{ // comment\n "theme":"dark", "fonts":{"ui":{"family":["SettingsFont"]}} }';
    const config = JSON.stringify({ fonts: { ui: { fallback: ["ConfigFallback"] }, mono: { family: ["ConfigMono"] } } });
    const theme = JSON.stringify({ fonts: { ui: { family: ["ThemeFont"] }, mono: { family: ["ThemeMono"] } } });
    fs.writeFileSync(path.join(home, ".gemini", "settings.json"), settings);
    fs.writeFileSync(path.join(home, ".gemini", "config", "fonts.json"), config);
    fs.writeFileSync(path.join(home, ".gemini", "themes", "dark.json"), theme);
    const { fonts, warnings } = loadFontsConfig(home);
    expect(warnings).toHaveLength(0);
    expect(fonts.ui.family).toEqual(["SettingsFont"]);
    expect(fonts.ui.fallback).toEqual(["ConfigFallback"]);
    expect(fonts.mono.family).toEqual(["ConfigMono"]);
    expect(fs.readFileSync(path.join(home, ".gemini", "config", "fonts.json"), "utf8")).toBe(config);
    expect(buildCustomFontsCss(fonts)).toContain("NerdFallback");
  });

  test("missing and malformed files are safe and retain built-in fallback", () => {
    const home = tempHome();
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(path.join(home, ".gemini", "settings.json"), "{ broken json");
    fs.writeFileSync(path.join(home, ".gemini", "config", "fonts.json"), "{ also broken");
    const { fonts, warnings } = loadFontsConfig(home);
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(fonts.iconFallback.enabled).toBe(true);
    expect(buildCustomFontsCss(fonts)).toContain("NerdFallback");
  });

  test("theme polling uses a safe themes/<id>.json path", () => {
    const home = tempHome();
    fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
    fs.writeFileSync(path.join(home, ".gemini", "settings.json"), JSON.stringify({ theme: "dark" }));
    expect(configCacheKey(home)).toContain(path.join("themes", "dark.json"));
    expect(configCacheKey(home)).not.toContain(path.join("themes", "dark", ".json"));
    fs.writeFileSync(path.join(home, ".gemini", "settings.json"), JSON.stringify({ theme: "../secret" }));
    expect(configCacheKey(home)).toContain("theme:invalid");
    expect(loadFontsConfig(home).warnings.some((warning: string) => warning.includes("secret"))).toBe(false);
  });
});

describe("custom fonts CSS", () => {
  test("native stacks are retained and NerdFallback precedes configured fallbacks", () => {
    const css = buildCustomFontsCss({ uiFamily: ["Inter"], monoFamily: ["JetBrains Mono"] });
    const stacks = [
      ["--font-ui", "Google Sans Flex", "Inter"],
      ["--font-sans", "Google Sans Flex", "Inter"],
      ["--font-family", "Google Sans Flex", "Inter"],
      ["--font-mono", "Google Sans Code", "JetBrains Mono"],
      ["--editor-font-family", "Google Sans Code", "JetBrains Mono"],
      ["--sw-mono", "Google Sans Code", "JetBrains Mono"],
      ["--sw-font", "Google Sans Flex", "Inter"],
    ] as const;
    for (const [variable, native, configured] of stacks) {
      const declaration = (css.match(new RegExp(`${variable}: ([^;]+);`))?.[1] ?? "").replace(/\s*!important\s*$/, "").trim();
      expect(declaration).toContain(native);
      expect(declaration).toContain(configured);
      expect(declaration.indexOf(native)).toBeLessThan(declaration.indexOf('"NerdFallback"'));
      expect(declaration.indexOf('"NerdFallback"')).toBeLessThan(declaration.indexOf(configured));
    }
    expect(css).toContain("Google Sans Flex");
    expect(css).toContain("Google Sans Code");
    expect(css).toContain("ui-monospace");
    expect(css).toContain("Courier New");
    expect(css).toContain("Helvetica Neue");
    expect(css).toContain("var(--custom-fonts-native-font-mono");
    expect(css).toContain("var(--custom-fonts-native-editor");
    expect(css).toContain("Inter");
    expect(css).toContain("JetBrains Mono");
  });

  test("legacy PUA config prioritizes NerdFallback and preserves overrides", () => {
    const unicodeRange = "U+E000-F8FF, U+F0000-FFFFD, U+100000-10FFFF";
    const config = {
      ui: { family: [], fallback: ["Cascadia Mono NF"] },
      mono: { family: [], fallback: ["Cascadia Mono NF"] },
      overrides: [{
        alias: "UserNerdSymbols",
        local: "CascadiaMonoNF-Regular",
        priority: "afterPrimary",
        unicodeRange,
        sizeAdjust: "100%",
      }],
      rawCss: "",
    };
    const css = buildCustomFontsCss(config);
    const rules = css.split("\n");
    const uiRule = rules.find((rule: string) => rule.includes(".sidebar") && rule.includes("font-family"))!;
    const monoRule = rules.find((rule: string) => rule.includes("code, pre, kbd, samp"))!;
    const uiStack = uiRule.match(/ font-family: ([^;]+);/)?.[1] ?? "";
    const monoStack = monoRule.match(/ font-family: ([^;]+);/)?.[1] ?? "";
    for (const [stack, native] of [[uiStack, "Google Sans Flex"], [monoStack, "Google Sans Code"]] as const) {
      expect(stack).toContain(native);
      const fallback = stack.indexOf('"NerdFallback"');
      expect(fallback).toBeGreaterThan(-1);
      expect(stack.indexOf(native)).toBeLessThan(fallback);
      expect(fallback).toBeLessThan(stack.indexOf("UserNerdSymbols"));
      expect(fallback).toBeLessThan(stack.indexOf('"Cascadia Mono NF"'));
    }

    const fallbackFace = rules.find((rule: string) => rule.includes('font-family: "NerdFallback"'))!;
    expect(fallbackFace).toContain(`unicode-range: ${unicodeRange}`);
    expect(fallbackFace).toContain("size-adjust: 62%");
    const overrideFace = rules.find((rule: string) => rule.includes('font-family: "UserNerdSymbols"'))!;
    expect(overrideFace).toContain('src: local("CascadiaMonoNF-Regular")');
    expect(overrideFace).toContain(`unicode-range: ${unicodeRange}`);
    expect(overrideFace).toContain("size-adjust: 100%");
    expect(monoRule).toContain('[data-lexical-editor="true"]:not([data-testid="agent-input-box"] [data-lexical-editor="true"])');
    expect(monoRule).toContain("code, pre, kbd, samp");

    const configuredCss = buildCustomFontsCss({
      ...config,
      iconFallback: { local: "CustomNerd", unicodeRange: "U+E000-F8FF", sizeAdjust: "70%" },
      rawCss: ".raw{color:red}",
    });
    const configuredFace = configuredCss.split("\n").find((rule: string) => rule.includes('font-family: "NerdFallback"'))!;
    expect(configuredFace).toContain('local("CustomNerd")');
    expect(configuredFace).toContain("unicode-range: U+E000-F8FF");
    expect(configuredFace).toContain("size-adjust: 70%");
    expect(configuredCss).toContain('"NerdFallback", UserNerdSymbols, "Cascadia Mono NF"');
    expect(configuredCss).toContain(".raw{color:red}");
  });

  test("UI and editor selectors are separate and editors stay out of UI stack", () => {
    const css = buildCustomFontsCss({});
    const rules = css.split("\n");
    const uiRule = rules.find((rule: string) => rule.includes(".sidebar") && rule.includes("font-family"))!;
    const monoRule = rules.find((rule: string) => rule.includes("code, pre, kbd, samp"))!;
    expect(uiRule).not.toContain(".monaco-editor");
    expect(uiRule).not.toContain(".cm-editor");
    expect(uiRule).toContain("[data-markdown-root]");
    expect(uiRule).toContain("[data-turn-content]");
    expect(uiRule).toContain('[data-testid="user-message-content"]');
    expect(uiRule).toContain('[data-testid="agent-response"]');
    expect(uiRule).toContain('"NerdFallback" !important');
    for (const selector of ["code", "pre", "kbd", "samp", ".monaco-editor", ".cm-editor", '[class*="mono"]']) {
      expect(monoRule).toContain(selector);
    }
    expect(monoRule).toContain("Google Sans Code");
    expect(monoRule).toContain(".font-mono");
    expect(monoRule).toContain("Courier New");
    expect(monoRule).toContain('[data-lexical-editor="true"]:not([data-testid="agent-input-box"] [data-lexical-editor="true"])');
    expect(monoRule).not.toContain('[class*="code"]');
    expect(monoRule).toContain('"NerdFallback" !important');
    expect(css).not.toContain("span.truncate");
    expect(css).not.toMatch(/(^|,)\s*\*\s*\{[^}]*font-family[^}]*!important/);
  });

  test("mono selector excludes only the composer lexical editor", () => {
    const css = buildCustomFontsCss({});
    const rules = css.split("\n");
    const uiRule = rules.find((rule: string) => rule.includes(".sidebar") && rule.includes("font-family"))!;
    const monoRule = rules.find((rule: string) => rule.includes("code, pre, kbd, samp"))!;
    const lexicalSelector = '[data-lexical-editor="true"]:not([data-testid="agent-input-box"] [data-lexical-editor="true"])';
    const generatedSelectors = monoRule.slice(0, monoRule.indexOf(" {")).split(", ");
    expect(generatedSelectors).toContain("code");
    expect(generatedSelectors).toContain("pre");
    expect(generatedSelectors).toContain(lexicalSelector);
    expect(generatedSelectors).toContain(".font-mono");
    expect(generatedSelectors).toContain('[class*="mono"]');

    const html = `<div id="antigravity" class="agentSidePanelInputBox surface-composer"><div id="input-box" data-testid="agent-input-box"><div id="composer" contenteditable="true" data-lexical-editor="true" role="combobox"></div></div></div><div id="outside" data-lexical-editor="true"></div><div id="font-mono" class="font-mono"></div><code id="code"></code><pre id="pre"></pre>`;
    const lexicalMatches = matchingIds(html, '[data-lexical-editor="true"]');
    const composerMatches = matchingIds(html, '[data-testid="agent-input-box"] [data-lexical-editor="true"]');
    const generatedLexicalMatches = generatedSelectors.includes(lexicalSelector)
      ? lexicalMatches.filter((id) => !composerMatches.includes(id))
      : [];
    expect(generatedLexicalMatches).toEqual(["outside"]);
    expect(generatedLexicalMatches).not.toContain("composer");
    const generatedCodeMatches = generatedSelectors.includes("code") && generatedSelectors.includes("pre")
      ? matchingIds(html, "code, pre")
      : [];
    expect(generatedCodeMatches).toEqual(["code", "pre"]);
    const fontMonoMatches = matchingIds(html, generatedSelectors.filter((selector) => selector === ".font-mono" || selector === '[class*="mono"]').join(", "));
    expect(fontMonoMatches).toContain("font-mono");
    expect(uiRule).toContain("Google Sans Flex");
    expect(uiRule).toContain('"NerdFallback" !important');
    expect(uiRule).not.toContain("#antigravity.agentSidePanelInputBox.surface-composer");
  });

  test("UI fallback is global without scoped font overrides", () => {
    const css = buildCustomFontsCss({});
    expect(css).toContain('[data-testid="agent-response"]');
    expect(css).not.toContain("interaction-takeover-card");
    expect(css).not.toContain("ask-question-entry-readonly");
    expect(css).not.toContain("#antigravity.agentSidePanelInputBox");
    const uiRule = css.split("\n").find((rule: string) => rule.includes(".sidebar") && rule.includes("font-family"))!;
    const uiSelectors = uiRule.slice(0, uiRule.indexOf(" {")).split(", ");
    expect(uiSelectors).not.toContain(".composer");
    expect(uiSelectors).not.toContain(".chat-input");
    expect(uiSelectors).not.toContain(".prompt-input");
    expect(uiRule).not.toContain("dialog");
    expect(uiRule).not.toContain("assistant");
  });

  test("legacy override faces and role size adjustment remain valid", () => {
    const css = buildCustomFontsCss({
      ui: { family: ["Inter"], sizeAdjust: "110%" },
      overrides: [{
        alias: "Noto Emoji",
        local: "Noto Color Emoji",
        priority: "beforePrimary",
        unicodeRange: "U+1F300-1F5FF",
        sizeAdjust: "120%",
        ascentOverride: "80%",
        descentOverride: "20%",
      }],
    });
    expect(css).toContain('font-family: "Noto Emoji"');
    expect(css).toContain('src: local("Noto Color Emoji")');
    expect(css).toContain("unicode-range: U+1F300-1F5FF");
    expect(css).toContain('font-family: "Inter"');
    expect(css).toContain("size-adjust: 110%");
  });

  test("rawCss keeps safe CSS and neutralizes imports and external urls", () => {
    const config = parseFontsConfig({
      rawCss: "@import url(https://evil.example/x.css); .sidebar { background: #101010; } img { background: url(https://evil.example/a.png); }",
    }).fonts;
    const css = buildCustomFontsCss(config);
    expect(css).toContain(".sidebar { background: #101010; }");
    expect(css).not.toContain("@import");
    expect(css).not.toContain("https://evil.example/a.png");
    expect(css).toContain("url(data:,)");
  });
});

describe("custom fonts JavaScript injection", () => {
  test("runtime and generated scripts are syntactically valid", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "..", "fixes", "customFonts.js"), "utf8");
    expect(() => new Function(source)).not.toThrow();
    const css = buildCustomFontsCss({ rawCss: "body { color: red; }" });
    expect(() => new Function(buildInjectionScript(css))).not.toThrow();
  });

  test("rawCss is escaped without evaluating backticks or interpolation", () => {
    const rawCss = 'body::after{content:"</style>` ${danger} \\"quoted\\"";}';
    const css = buildCustomFontsCss(parseFontsConfig({ rawCss }).fonts);
    const script = buildInjectionScript(css);
    expect(script).toContain("\\u003c/style>");
    expect(() => new Function(script)).not.toThrow();
    const { document, styles } = fakeDocument();
    const window: Record<string, unknown> = {};
    new Function("document", "window", script)(document, window);
    expect(styles.size).toBe(1);
    expect(styles.get("custom-fonts")?.textContent).toContain(rawCss);
  });

  test("native editor stack is captured once before CSS injection", () => {
    const { document } = fakeDocument();
    const native = "'Google Sans Code', ui-monospace, 'Courier New', monospace";
    const properties = new Map<string, string>();
    Object.assign(document.documentElement, {
      style: { setProperty: (name: string, value: string) => properties.set(name, value) },
    });
    let current = native;
    const window = {
      getComputedStyle: () => ({ getPropertyValue: () => current }),
    };
    const script = buildInjectionScript("body{color:red}");
    const execute = () => new Function("document", "window", script)(document, window);
    execute();
    expect(properties.get("--custom-fonts-native-editor")).toBe(native);
    current = "changed";
    execute();
    expect(properties.get("--custom-fonts-native-editor")).toBe(native);
  });

  test("native UI and per-variable stacks are captured before injection", () => {
    const { document } = fakeDocument();
    const properties = new Map();
    const nativeSans = 'system-ui, -apple-system, "Segoe UI", sans-serif';
    const nativeMono = '"Google Sans Code", ui-monospace, monospace';
    const nativeUi = '"Google Sans Flex", "Google Sans", sans-serif';
    const values = new Map([
      ["--font-sans", nativeSans],
      ["--font-mono", nativeMono],
      ["--editor-font-family", nativeMono],
    ]);
    document.body = {};
    Object.assign(document.documentElement, {
      style: { setProperty: (name: string, value: string) => properties.set(name, value) },
    });
    const window = {
      getComputedStyle: (element: unknown) => ({
        fontFamily: element === document.body ? nativeUi : "",
        getPropertyValue: (name: string) => values.get(name) ?? "",
      }),
    };
    const script = buildInjectionScript("body{color:red}");
    const execute = () => new Function("document", "window", script)(document, window);
    execute();
    expect(properties.get("--custom-fonts-native-font-sans")).toBe(nativeSans);
    expect(properties.get("--custom-fonts-native-font-mono")).toBe(nativeMono);
    expect(properties.get("--custom-fonts-native-editor")).toBe(nativeMono);
    expect(properties.get("--custom-fonts-native-ui")).toBe(nativeUi);
    values.set("--font-sans", "changed");
    execute();
    expect(properties.get("--custom-fonts-native-font-sans")).toBe(nativeSans);
  });

  test("style updater is idempotent across repeated executions", () => {
    const { document, styles } = fakeDocument();
    const window: Record<string, unknown> = {};
    const script = buildInjectionScript("body{color:red}");
    const execute = () => new Function("document", "window", script)(document, window);
    execute();
    execute();
    execute();
    expect(styles.size).toBe(1);
    expect(styles.get("custom-fonts")?.textContent).toBe("body{color:red}");
  });

  test("sidebar injection has no PUA vertical compensation", () => {
    const css = buildCustomFontsCss({});
    const script = buildInjectionScript(css);
    expect(css).not.toContain("custom-fonts-pua");
    expect(css).not.toContain("translateY");
    expect(script).not.toContain("wrapSidebarPua");
    expect(script).not.toContain("custom-fonts-pua");
  });

  test("applyToWindow dedupes load listeners and handles child frames", () => {
    const home = tempHome();
    fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
    const scripts: string[] = [];
    const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
    const contents = {
      isDestroyed: () => false,
      executeJavaScript: (script: string) => {
        scripts.push(script);
        return Promise.resolve();
      },
      on: (event: string, callback: (...args: unknown[]) => void) => {
        (listeners[event] ??= []).push(callback);
      },
    };
    const win = { webContents: contents, on: () => {} };
    applyToWindow(win, home);
    expect(scripts).toHaveLength(1);
    applyToWindow(win, home);
    expect(scripts).toHaveLength(2);
    expect(listeners["did-finish-load"]).toHaveLength(1);
    expect(listeners["did-frame-finish-load"]).toHaveLength(1);
    listeners["did-finish-load"]![0]!();
    expect(scripts.length).toBe(3);
    const childScripts: string[] = [];
    listeners["did-frame-finish-load"]![0]!({}, { executeJavaScript: (script: string) => childScripts.push(script) });
    expect(childScripts).toHaveLength(1);
    applyToWindow(win, home);
    expect(listeners["did-finish-load"]).toHaveLength(1);
    expect(listeners["did-frame-finish-load"]).toHaveLength(1);
  });

  test("applyToWindow never throws on a broken window", () => {
    const brokenWin = {
      webContents: { executeJavaScript: () => { throw new Error("boom"); } },
      on: () => { throw new Error("boom"); },
    };
    expect(() => applyToWindow(brokenWin)).not.toThrow();
  });
});
