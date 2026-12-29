// Runtime custom-fonts injector for the Antigravity Hub UI.
// Lives at dist/customFonts.js inside app.asar. It reads user configuration,
// preserves the native font stacks, and maintains one style element per frame.
// All entry points are best-effort so a font problem cannot break the Hub.

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

let electron = null;
try {
  const loaded = require("electron");
  if (loaded && typeof loaded === "object") electron = loaded;
} catch {
  // Unit tests and non-Electron hosts do not provide the electron module.
}

const FALLBACK_ALIAS = "NerdFallback";
const DEFAULT_UNICODE_RANGE = "U+E000-F8FF, U+F0000-FFFFD, U+100000-10FFFF";
const DEFAULT_ICON_FALLBACK = {
  enabled: true,
  local: ["SymbolsNFM", "Symbols Nerd Font Mono"],
  unicodeRange: DEFAULT_UNICODE_RANGE,
  sizeAdjust: "62%",
  ascentOverride: "95%",
  descentOverride: "15%",
};
const NAME_PATTERN = /^[A-Za-z0-9 _.-]{1,80}$/;
const UNICODE_RANGE_ITEM_PATTERN = /^U\+[0-9A-Fa-f?]+(?:-[0-9A-Fa-f?]+)?$/;
const PERCENT_PATTERN = /^\d+(?:\.\d+)?%$/;
const THEME_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_ENTRIES = 8;
const POLL_INTERVAL_MS = 2000;

// These are the native stacks used by the Hub. They are retained in every
// generated stack; the fallback alias is appended only after all of them.
const BUILTIN_FONTS = {
  ui: ["Google Sans Flex", "Google Sans"],
  mono: ["Google Sans Code"],
};
const GENERIC_FONTS = {
  ui: ["system-ui", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica Neue", "Arial", "sans-serif"],
  mono: ["ui-monospace", "SFMono-Regular", "Menlo", "Monaco", "Consolas", "Liberation Mono", "Courier New", "monospace"],
};
const NATIVE_UI_STACK = [...BUILTIN_FONTS.ui, ...GENERIC_FONTS.ui];
const NATIVE_MONO_STACK = [...BUILTIN_FONTS.mono, ...GENERIC_FONTS.mono];

// Editors are intentionally absent from this list. Their native mono stack is
// handled by MONO_SELECTORS below, rather than being overridden by the UI rule.
const UI_SELECTORS = [
  "html",
  "body",
  ":root",
  "#root",
  "#app",
  ".app",
  ".hub",
  ".sidebar",
  ".sidebar-header",
  ".sidebar-content",
  ".session-page",
  ".session",
  ".chat",
  ".chat-input",
  ".prompt-input",
  ".composer",
  ".toolbar",
  ".titlebar",
  ".menu",
  ".tabs",
  ".tab",
  ".panel",
  // Observed Hub session and markdown/prose containers.
  "[data-turn-content]",
  "[data-markdown-root]",
  '[data-testid="user-message"]',
  '[data-testid="user-input-step"]',
  '[data-testid="user-message-bubble"]',
  '[data-testid="user-message-content"]',
  '[data-testid="agent-response"]',
  '[data-testid="commentable-content"]',
  "[data-print-root]",
];
const MONO_SELECTORS = [
  "code",
  "pre",
  "kbd",
  "samp",
  ".monaco-editor",
  ".cm-editor",
  '[data-lexical-editor="true"]:not([data-testid="agent-input-box"] [data-lexical-editor="true"])',
  '[class*="mono"]',
  ".md-code",
  ".code-block",
  ".token",
];

// Capture each native variable independently before the first style injection.
// The custom properties are set by buildInjectionScript and consumed below;
// non-empty native values therefore survive unchanged, with fallbacks appended.
const UI_VARIABLE_NATIVE = {
  "--font-ui": "--custom-fonts-native-font-ui",
  "--font-sans": "--custom-fonts-native-font-sans",
  "--font-family": "--custom-fonts-native-font-family",
  "--vscode-font-family": "--custom-fonts-native-vscode-font-family",
  "--sw-font": "--custom-fonts-native-sw-font",
  "--default-font-family": "--custom-fonts-native-default-font-family",
  "--default-sans-font-family": "--custom-fonts-native-default-sans-font-family",
};
const MONO_VARIABLE_NATIVE = {
  "--font-mono": "--custom-fonts-native-font-mono",
  "--editor-font-family": "--custom-fonts-native-editor",
  "--sw-mono": "--custom-fonts-native-sw-mono",
  "--default-mono-font-family": "--custom-fonts-native-default-mono-font-family",
};
const NATIVE_VARIABLE_PROPERTIES = { ...UI_VARIABLE_NATIVE, ...MONO_VARIABLE_NATIVE };

function warn(message) {
  try {
    console.warn("[custom-fonts]", message);
  } catch {
    // Logging must never interrupt injection.
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(object, key) {
  return isRecord(object) && Object.prototype.hasOwnProperty.call(object, key);
}

function freshIconFallback() {
  return {
    enabled: DEFAULT_ICON_FALLBACK.enabled,
    local: [...DEFAULT_ICON_FALLBACK.local],
    unicodeRange: DEFAULT_ICON_FALLBACK.unicodeRange,
    sizeAdjust: DEFAULT_ICON_FALLBACK.sizeAdjust,
    ascentOverride: DEFAULT_ICON_FALLBACK.ascentOverride,
    descentOverride: DEFAULT_ICON_FALLBACK.descentOverride,
  };
}

// Strips // and /* */ comments outside string literals so JSONC configs parse.
function stripJsonComments(text) {
  let out = "";
  let inString = false;
  let quote = "";
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (c === "\n") {
        inLineComment = false;
        out += c;
      }
      continue;
    }
    if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        if (i + 1 < text.length) {
          out += text[i + 1];
          i++;
        }
        continue;
      }
      if (c === quote) inString = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      quote = c;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      inLineComment = true;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

function readJsonFile(file, warnings) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(stripJsonComments(fs.readFileSync(file, "utf8")));
  } catch (error) {
    warnings.push(`skipped ${file}: ${error.message}`);
    return null;
  }
}

function sanitizeThemeId(id) {
  if (typeof id !== "string" || !THEME_ID_PATTERN.test(id) || id === "." || id === "..") return null;
  return id;
}

function validateName(name, context) {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    return { ok: false, value: null, warning: `dropped invalid name "${String(name)}" in ${context}` };
  }
  return { ok: true, value: name, warning: null };
}

function validateUnicodeRange(range, context) {
  if (typeof range !== "string" || range.trim().length === 0) {
    return { ok: false, value: null, warning: `dropped invalid unicodeRange in ${context}` };
  }
  const items = range.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
  if (items.length === 0) {
    return { ok: false, value: null, warning: `dropped empty unicodeRange in ${context}` };
  }
  for (const item of items) {
    if (!UNICODE_RANGE_ITEM_PATTERN.test(item)) {
      return { ok: false, value: null, warning: `dropped invalid unicodeRange "${item}" in ${context}` };
    }
    const parts = item.slice(2).split("-");
    for (const part of parts) {
      if (part.includes("?")) continue;
      const value = Number.parseInt(part, 16);
      if (!Number.isFinite(value) || value < 0 || value > 0x10ffff) {
        return { ok: false, value: null, warning: `dropped unicodeRange "${item}" in ${context}: code point out of range` };
      }
    }
    if (parts.length === 2 && !parts[0].includes("?") && !parts[1].includes("?")) {
      const start = Number.parseInt(parts[0], 16);
      const end = Number.parseInt(parts[1], 16);
      if (start > end) {
        return { ok: false, value: null, warning: `dropped unicodeRange "${item}" in ${context}: range start after end` };
      }
    }
  }
  return { ok: true, value: range.trim(), warning: null };
}

function validatePercent(value, context, minimum = 50, maximum = 150) {
  let normalized = value;
  if (typeof value === "number" && Number.isFinite(value)) normalized = `${value}%`;
  if (typeof normalized !== "string" || !PERCENT_PATTERN.test(normalized)) {
    return { ok: false, value: null, warning: `dropped invalid percent "${String(value)}" in ${context}` };
  }
  const number = Number.parseFloat(normalized);
  if (!Number.isFinite(number) || number < minimum || number > maximum) {
    return { ok: false, value: null, warning: `dropped percent "${normalized}" in ${context}: out of ${minimum}..${maximum}` };
  }
  return { ok: true, value: normalized, warning: null };
}

function validateList(list, context, warnings) {
  const valid = [];
  if (!Array.isArray(list)) {
    if (list !== undefined) warnings.push(`dropped malformed list in ${context}`);
    return valid;
  }
  for (const entry of list) {
    const result = validateName(entry, context);
    if (result.ok) valid.push(result.value);
    else warnings.push(result.warning);
    if (valid.length >= MAX_ENTRIES) {
      warnings.push(`dropped entries beyond ${MAX_ENTRIES} in ${context}`);
      break;
    }
  }
  return valid;
}

function validateOverride(override, warnings) {
  if (!isRecord(override)) {
    warnings.push("dropped malformed override entry");
    return null;
  }
  const alias = validateName(override.alias, "overrides.alias");
  const local = validateName(override.local, "overrides.local");
  if (!alias.ok || !local.ok) {
    warnings.push(alias.warning ?? local.warning);
    return null;
  }
  // The built-in alias is generated exactly once from iconFallback.
  if (alias.value.toLowerCase() === FALLBACK_ALIAS.toLowerCase()) return null;
  const priority = override.priority;
  if (priority !== "beforePrimary" && priority !== "afterPrimary") {
    warnings.push(`dropped override "${alias.value}": priority must be beforePrimary or afterPrimary`);
    return null;
  }
  const result = {
    alias: alias.value,
    local: local.value,
    priority,
    unicodeRange: null,
    sizeAdjust: null,
    ascentOverride: null,
    descentOverride: null,
  };
  if (override.unicodeRange !== undefined && override.unicodeRange !== null) {
    const range = validateUnicodeRange(override.unicodeRange, "overrides.unicodeRange");
    if (!range.ok) {
      warnings.push(range.warning);
      return null;
    }
    result.unicodeRange = range.value;
  }
  for (const key of ["sizeAdjust", "ascentOverride", "descentOverride"]) {
    if (override[key] !== undefined && override[key] !== null) {
      const minimum = key === "sizeAdjust" ? 50 : 0;
      const maximum = key === "sizeAdjust" ? 150 : 200;
      const percent = validatePercent(override[key], `overrides.${key}`, minimum, maximum);
      if (!percent.ok) {
        warnings.push(percent.warning);
        return null;
      }
      result[key] = percent.value;
    }
  }
  return result;
}

function validateRole(role, config, warnings) {
  const validated = { family: [], fallback: [], sizeAdjust: null };
  if (!isRecord(config)) return validated;
  validated.family = validateList(config.family, `${role}.family`, warnings);
  validated.fallback = validateList(config.fallback, `${role}.fallback`, warnings);
  if (config.sizeAdjust !== undefined && config.sizeAdjust !== null) {
    const percent = validatePercent(config.sizeAdjust, `${role}.sizeAdjust`);
    if (!percent.ok) warnings.push(percent.warning);
    else validated.sizeAdjust = percent.value;
  }
  return validated;
}

function emptyFonts() {
  return {
    iconFallback: freshIconFallback(),
    uiFamily: [],
    monoFamily: [],
    rawCss: "",
    ui: { family: [], fallback: [], sizeAdjust: null },
    mono: { family: [], fallback: [], sizeAdjust: null },
    overrides: [],
  };
}

function normalizeLocalSources(value, warnings) {
  const single = typeof value === "string";
  const values = single ? [value] : Array.isArray(value) ? value : null;
  if (values === null || values.length === 0) {
    if (value !== undefined) warnings.push("dropped malformed iconFallback.local; using defaults");
    return [...DEFAULT_ICON_FALLBACK.local];
  }
  const normalized = [];
  for (const entry of values.slice(0, MAX_ENTRIES)) {
    const result = validateName(entry, "iconFallback.local");
    if (!result.ok) {
      warnings.push(result.warning);
      return [...DEFAULT_ICON_FALLBACK.local];
    }
    normalized.push(result.value);
  }
  if (normalized.length === 0) return [...DEFAULT_ICON_FALLBACK.local];
  return single ? normalized[0] : normalized;
}

function sanitizeRawCss(value) {
  if (typeof value !== "string") return "";
  let css = value.replace(/@import\s+[^;]+;/gi, "");
  css = css.replace(/url\(\s*(?!data:)[^)]*\)/gi, "url(data:,)");
  return css;
}

function parseIconFallback(raw, fonts, warnings) {
  if (raw === undefined) return;
  if (!isRecord(raw)) {
    warnings.push("dropped malformed iconFallback; using defaults");
    return;
  }
  const target = fonts.iconFallback;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === "boolean") target.enabled = raw.enabled;
    else warnings.push("dropped malformed iconFallback.enabled; using default");
  }
  if (raw.local !== undefined) target.local = normalizeLocalSources(raw.local, warnings);
  if (raw.unicodeRange !== undefined) {
    const range = validateUnicodeRange(raw.unicodeRange, "iconFallback.unicodeRange");
    if (range.ok) target.unicodeRange = range.value;
    else {
      warnings.push(range.warning);
      target.unicodeRange = DEFAULT_ICON_FALLBACK.unicodeRange;
    }
  }
  const metrics = [
    ["sizeAdjust", 50, 150],
    ["ascentOverride", 0, 200],
    ["descentOverride", 0, 200],
  ];
  for (const [key, minimum, maximum] of metrics) {
    if (raw[key] === undefined) continue;
    const percent = validatePercent(raw[key], `iconFallback.${key}`, minimum, maximum);
    if (percent.ok) target[key] = percent.value;
    else {
      warnings.push(percent.warning);
      target[key] = DEFAULT_ICON_FALLBACK[key];
    }
  }
}

function unwrapFonts(raw) {
  if (!isRecord(raw)) return raw;
  // Accept both the documented direct shape and the older {fonts: ...} wrapper.
  if (isRecord(raw.fonts) && !own(raw, "iconFallback") && !own(raw, "uiFamily") && !own(raw, "monoFamily") && !own(raw, "rawCss")) {
    return raw.fonts;
  }
  return raw;
}

function parseFontsConfig(input) {
  const warnings = [];
  const fonts = emptyFonts();
  const raw = unwrapFonts(input);
  if (!isRecord(raw)) {
    warnings.push("fonts config is not an object");
    return { fonts, warnings };
  }
  parseIconFallback(raw.iconFallback, fonts, warnings);

  // New flat fields coexist with the legacy ui/mono shape. Keep both forms so
  // existing fonts.json and theme files continue to work unchanged.
  fonts.ui = validateRole("ui", raw.ui, warnings);
  fonts.mono = validateRole("mono", raw.mono, warnings);
  fonts.uiFamily = raw.uiFamily !== undefined
    ? validateList(raw.uiFamily, "uiFamily", warnings)
    : [...fonts.ui.family];
  fonts.monoFamily = raw.monoFamily !== undefined
    ? validateList(raw.monoFamily, "monoFamily", warnings)
    : [...fonts.mono.family];

  if (Array.isArray(raw.overrides)) {
    for (const entry of raw.overrides) {
      const validated = validateOverride(entry, warnings);
      if (validated !== null) fonts.overrides.push(validated);
      if (fonts.overrides.length >= MAX_ENTRIES) {
        warnings.push(`dropped overrides beyond ${MAX_ENTRIES}`);
        break;
      }
    }
  } else if (raw.overrides !== undefined) {
    warnings.push("dropped malformed overrides");
  }
  if (raw.rawCss !== undefined) {
    if (typeof raw.rawCss === "string") fonts.rawCss = sanitizeRawCss(raw.rawCss);
    else warnings.push("dropped malformed rawCss");
  }
  return { fonts, warnings };
}

// Merge raw sources before validation. This preserves the distinction between
// an omitted setting and a malformed setting, and keeps theme/settings
// precedence predictable.
function mergeRawFonts(theme, user) {
  const base = isRecord(theme) ? unwrapFonts(theme) : {};
  const overlay = isRecord(user) ? unwrapFonts(user) : {};
  const merged = { ...base };
  if (isRecord(base.iconFallback) || isRecord(overlay.iconFallback)) {
    merged.iconFallback = { ...(isRecord(base.iconFallback) ? base.iconFallback : {}), ...(isRecord(overlay.iconFallback) ? overlay.iconFallback : {}) };
  }
  for (const key of ["uiFamily", "monoFamily"]) {
    if (Array.isArray(overlay[key]) && overlay[key].length > 0) merged[key] = [...overlay[key]];
    else if (Array.isArray(base[key])) merged[key] = [...base[key]];
    else if (overlay[key] !== undefined) merged[key] = overlay[key];
  }
  for (const role of ["ui", "mono"]) {
    const baseRole = isRecord(base[role]) ? base[role] : {};
    const userRole = isRecord(overlay[role]) ? overlay[role] : {};
    const roleMerged = { ...baseRole };
    for (const key of ["family", "fallback"]) {
      if (Array.isArray(userRole[key]) && userRole[key].length > 0) roleMerged[key] = [...userRole[key]];
      else if (Array.isArray(baseRole[key])) roleMerged[key] = [...baseRole[key]];
      else if (userRole[key] !== undefined) roleMerged[key] = userRole[key];
    }
    if (userRole.sizeAdjust !== undefined) roleMerged.sizeAdjust = userRole.sizeAdjust;
    merged[role] = roleMerged;
  }
  if (Array.isArray(overlay.overrides) && overlay.overrides.length > 0) merged.overrides = [...overlay.overrides];
  else if (Array.isArray(base.overrides)) merged.overrides = [...base.overrides];
  else if (overlay.overrides !== undefined) merged.overrides = overlay.overrides;
  if (typeof overlay.rawCss === "string" && overlay.rawCss.trim().length > 0) merged.rawCss = overlay.rawCss;
  else if (typeof base.rawCss === "string") merged.rawCss = base.rawCss;
  else if (overlay.rawCss !== undefined) merged.rawCss = overlay.rawCss;
  return merged;
}

function mergeFonts(themeFonts, userFonts) {
  return parseFontsConfig(mergeRawFonts(themeFonts, userFonts)).fonts;
}

function quoteName(name) {
  if (name === FALLBACK_ALIAS) return quoteFontName(name);
  if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(name) || /^(?:system-ui|sans-serif|monospace|ui-monospace|-apple-system|BlinkMacSystemFont)$/.test(name)) return name;
  return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function quoteFontName(name) {
  return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function stackToCss(stack) {
  return stack.map(quoteName).join(", ");
}

function roleFamilies(config, role) {
  const flat = role === "ui" ? config.uiFamily : config.monoFamily;
  const legacy = config[role]?.family;
  const result = [];
  const seen = new Set();
  for (const name of [...(Array.isArray(flat) ? flat : []), ...(Array.isArray(legacy) ? legacy : [])]) {
    const key = name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(name);
    }
  }
  return result;
}

// Builds a stack without discarding any native font. The alias is removed from
// the working list and pushed last, including when a legacy override used it.
function buildFontStack(role, input, nativeStack) {
  const config = parseFontsConfig(input).fonts;
  const stack = [];
  const seen = new Set();
  const push = (name) => {
    if (typeof name !== "string" || name.toLowerCase() === FALLBACK_ALIAS.toLowerCase()) return;
    const key = name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      stack.push(name);
    }
  };
  for (const override of config.overrides) {
    if (override.priority === "beforePrimary") push(override.alias);
  }
  for (const name of roleFamilies(config, role)) push(name);
  if (Array.isArray(nativeStack)) {
    for (const name of nativeStack) push(name);
  } else {
    for (const name of BUILTIN_FONTS[role]) push(name);
  }
  for (const override of config.overrides) {
    if (override.priority === "afterPrimary") push(override.alias);
  }
  for (const name of config[role]?.fallback ?? []) push(name);
  if (!Array.isArray(nativeStack)) {
    for (const name of GENERIC_FONTS[role]) push(name);
  }
  if (config.iconFallback.enabled) stack.push(FALLBACK_ALIAS);
  return stack;
}

function iconLocalSources(local) {
  const configured = Array.isArray(local) ? [...local] : [local];
  const fallback = "Symbols Nerd Font Mono";
  const sources = configured.filter((name) => typeof name === "string" && name !== fallback);
  sources.push(fallback);
  return sources;
}

function fontFaceBlock(familyName, localNames, extra) {
  const locals = Array.isArray(localNames) ? localNames : [localNames];
  const properties = [
    `font-family: ${quoteFontName(familyName)}`,
    `src: ${locals.filter((name) => typeof name === "string").map((name) => `local(${quoteFontName(name)})`).join(", ")}`,
  ];
  if (extra.unicodeRange !== null && extra.unicodeRange !== undefined) properties.push(`unicode-range: ${extra.unicodeRange}`);
  properties.push("font-weight: normal", "font-style: normal");
  if (extra.sizeAdjust !== null && extra.sizeAdjust !== undefined) properties.push(`size-adjust: ${extra.sizeAdjust}`);
  if (extra.ascentOverride !== null && extra.ascentOverride !== undefined) properties.push(`ascent-override: ${extra.ascentOverride}`);
  if (extra.descentOverride !== null && extra.descentOverride !== undefined) properties.push(`descent-override: ${extra.descentOverride}`);
  return `@font-face { ${properties.join("; ")}; }`;
}

// Build CSS tokens around native stacks. UI uses Google Sans Flex and Google Sans;
// mono keeps the captured editor stack. Configured families and NerdFallback
// are appended after the native entries.
function dynamicFontStack(role, config, nativeName) {
  const parts = [];
  const seen = new Set();
  const nativeNames = new Set((role === "ui" ? NATIVE_UI_STACK : NATIVE_MONO_STACK).map((name) => name.toLowerCase()));
  const pushName = (name) => {
    if (typeof name !== "string" || name.toLowerCase() === FALLBACK_ALIAS.toLowerCase()) return;
    const key = name.toLowerCase();
    if (nativeNames.has(key) || seen.has(key)) return;
    seen.add(key);
    parts.push(quoteName(name));
  };
  const fallbackName = role === "ui" ? "--custom-fonts-native-ui" : "--custom-fonts-native-editor";
  const nativeStack = role === "ui" ? NATIVE_UI_STACK : NATIVE_MONO_STACK;
  const native = role === "ui" ? stackToCss(nativeStack) : `var(${nativeName ?? fallbackName}, ${stackToCss(nativeStack)})`;
  for (const override of config.overrides) {
    if (override.priority === "beforePrimary") pushName(override.alias);
  }
  // Keep the native stack first. NerdFallback follows it immediately
  // so its PUA unicode-range wins over legacy PUA overrides and fallbacks;
  // non-PUA glyphs continue through those legacy entries unchanged.
  parts.push(native);
  if (config.iconFallback.enabled) parts.push(quoteName(FALLBACK_ALIAS));
  for (const name of roleFamilies(config, role)) pushName(name);
  for (const override of config.overrides) {
    if (override.priority === "afterPrimary") pushName(override.alias);
  }
  for (const name of config[role]?.fallback ?? []) pushName(name);
  return parts.join(", ");
}

function variableDeclarations(role, config, important) {
  const suffix = important ? " !important" : "";
  const variables = role === "ui" ? UI_VARIABLE_NATIVE : MONO_VARIABLE_NATIVE;
  return Object.entries(variables).map(([name, nativeName]) =>
    `${name}: ${dynamicFontStack(role, config, nativeName)}${suffix};`,
  ).join(" ");
}

function buildCustomFontsCss(input) {
  const config = parseFontsConfig(input).fonts;
  const blocks = [];
  const faces = new Set();
  const addFace = (block, alias) => {
    const key = alias.toLowerCase();
    if (!faces.has(key)) {
      faces.add(key);
      blocks.push(block);
    }
  };
  if (config.iconFallback.enabled) {
    addFace(fontFaceBlock(FALLBACK_ALIAS, iconLocalSources(config.iconFallback.local), config.iconFallback), FALLBACK_ALIAS);
  }
  for (const override of config.overrides) {
    addFace(fontFaceBlock(override.alias, [override.local], override), override.alias);
  }
  for (const role of ["ui", "mono"]) {
    const roleConfig = config[role];
    if (roleConfig.sizeAdjust !== null && roleConfig.sizeAdjust !== undefined && roleConfig.sizeAdjust !== "100%") {
      for (const name of roleFamilies(config, role)) {
        if (name.toLowerCase() !== FALLBACK_ALIAS.toLowerCase()) addFace(fontFaceBlock(name, [name], roleConfig), name);
      }
    }
  }

  const uiCss = dynamicFontStack("ui", config, "--custom-fonts-native-ui");
  const monoCss = dynamicFontStack("mono", config, "--custom-fonts-native-editor");
  const hasFallback = config.iconFallback.enabled;
  const hasConfiguration = roleFamilies(config, "ui").length > 0 || roleFamilies(config, "mono").length > 0 ||
    (config.ui.fallback ?? []).length > 0 || (config.mono.fallback ?? []).length > 0 ||
    config.overrides.length > 0 || config.rawCss.trim().length > 0;
  if (!hasFallback && !hasConfiguration) return "";

  // Set variables on the actual prose/code containers as well as :root. This
  // preserves scoped VS Code variables and puts the PUA fallback after native stacks.
  blocks.push(`:root { ${variableDeclarations("ui", config, true)} ${variableDeclarations("mono", config, true)} }`);
  blocks.push(`${UI_SELECTORS.join(", ")} { ${variableDeclarations("ui", config, true)} font-family: ${uiCss} !important; }`);
  blocks.push(`${MONO_SELECTORS.join(", ")} { ${variableDeclarations("mono", config, true)} font-family: ${monoCss} !important; }`);
  if (config.rawCss.trim().length > 0) blocks.push(config.rawCss);
  return blocks.join("\n");
}

function themeIdFromSettings(settings) {
  if (!isRecord(settings)) return "default";
  return settings.theme ?? settings.ui?.theme ?? settings.general?.theme ?? "default";
}

function themeFile(homeDir, themeId) {
  const safe = sanitizeThemeId(themeId);
  if (safe === null) return null;
  return path.join(homeDir, ".gemini", "themes", `${safe}.json`);
}

function sourceFromFile(file, key, warnings) {
  const value = readJsonFile(file, warnings);
  if (!isRecord(value)) return null;
  return isRecord(value[key]) ? value[key] : value;
}

function loadFontsConfig(homeDir) {
  const home = homeDir ?? os.homedir();
  const warnings = [];
  const settingsFile = path.join(home, ".gemini", "settings.json");
  const settings = readJsonFile(settingsFile, warnings);
  const themeId = themeIdFromSettings(settings);
  const themePath = themeFile(home, themeId);
  const sources = [];
  const theme = themePath === null ? null : sourceFromFile(themePath, "fonts", warnings);
  if (theme !== null) sources.push(theme);
  const config = sourceFromFile(path.join(home, ".gemini", "config", "fonts.json"), "fonts", warnings);
  if (config !== null) sources.push(config);
  if (isRecord(settings) && isRecord(settings.fonts)) sources.push(settings.fonts);
  let mergedRaw = {};
  for (const source of sources) mergedRaw = mergeRawFonts(mergedRaw, source);
  const parsed = parseFontsConfig(mergedRaw);
  warnings.push(...parsed.warnings);
  return { fonts: parsed.fonts, warnings };
}

function configCacheKey(homeDir) {
  const home = homeDir ?? os.homedir();
  const settingsFile = path.join(home, ".gemini", "settings.json");
  let themeId = "default";
  try {
    const settings = JSON.parse(stripJsonComments(fs.readFileSync(settingsFile, "utf8")));
    themeId = themeIdFromSettings(settings);
  } catch {
    // Missing or invalid settings use the safe default theme id.
  }
  const themePath = themeFile(home, themeId);
  const files = [
    settingsFile,
    path.join(home, ".gemini", "config", "fonts.json"),
    themePath,
  ];
  return files
    .map((file) => {
      if (file === null) return "theme:invalid";
      try {
        const stat = fs.statSync(file);
        return `${file}:${stat.mtimeMs}:${stat.size}`;
      } catch {
        return `${file}:missing`;
      }
    })
    .join("|");
}

// JSON.stringify supplies JavaScript string escaping. Escaping '<' also keeps
// rawCss containing </style> or </script> inert when the script is embedded.
function jsString(value) {
  return JSON.stringify(String(value))
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildInjectionScript(css) {
  // The only dynamic JavaScript values are JSON-stringified. In particular,
  // rawCss backticks, quotes and ${...} sequences are not evaluated.
  const serializedCss = jsString(css);
  const serializedVariables = JSON.stringify(NATIVE_VARIABLE_PROPERTIES);
  return `(function(){
var css=${serializedCss};
var variables=${serializedVariables};
var root=document.documentElement;
var body=document.body||root;
var store=window.__customFontsNativeStacks;
if(!store){store=window.__customFontsNativeStacks=new WeakMap();}
var native=store.get(document);
if(native===undefined){
native={variables:{},ui:"",editor:""};
try{
var clean=function(value){return typeof value==="string"?value.trim():"";};
var rootStyle=window.getComputedStyle?window.getComputedStyle(root):null;
var bodyStyle=window.getComputedStyle?window.getComputedStyle(body):null;
var read=function(name){var value="";if(rootStyle&&typeof rootStyle.getPropertyValue==="function"){value=rootStyle.getPropertyValue(name);}if(!value&&bodyStyle&&typeof bodyStyle.getPropertyValue==="function"){value=bodyStyle.getPropertyValue(name);}return clean(value);};
var names=Object.keys(variables);
for(var i=0;i<names.length;i++){native.variables[names[i]]=read(names[i]);}
native.ui=clean(bodyStyle&&bodyStyle.fontFamily)||clean(rootStyle&&rootStyle.fontFamily);
native.editor=read("--editor-font-family");
}catch{native={variables:{},ui:"",editor:""};}
store.set(document,native);
}
if(root.style&&typeof root.style.setProperty==="function"){
var nativeNames=Object.keys(variables);
for(var j=0;j<nativeNames.length;j++){var name=nativeNames[j];var value=native.variables[name];if(value){root.style.setProperty(variables[name],value);}}
if(native.ui){root.style.setProperty("--custom-fonts-native-ui",native.ui);}
if(native.editor){root.style.setProperty("--custom-fonts-native-editor",native.editor);}
}
var ensure=function(){var el=document.getElementById("custom-fonts");if(el){if(el.textContent!==css){el.textContent=css;}}else{var s=document.createElement("style");s.id="custom-fonts";s.textContent=css;if(document.head){document.head.appendChild(s);}else{document.documentElement.appendChild(s);}}};
ensure();
if(typeof MutationObserver==="function"){var previous=window.__customFontsObserver;if(previous){previous.disconnect();}var observer=new MutationObserver(ensure);window.__customFontsObserver=observer;observer.observe(document.documentElement,{childList:true,subtree:true});}
})();`;
}

let registeredWindows = new Set();
let activeContents = new Set();
let hookedContents = new WeakSet();
let hookedWindows = new WeakSet();
let contentHome = new WeakMap();
let watchersStarted = false;
let watchers = [];
let pollTimer = null;
let lastPollKey = null;
let watchHome = null;
let cssCache = { home: null, key: null, css: null };
let electronHookInstalled = false;
let electronApp = null;
let electronCreatedListener = null;

function contentsOf(target) {
  if (!target || typeof target !== "object") return null;
  if (typeof target.executeJavaScript === "function" && typeof target.on === "function") return target;
  try {
    const contents = target.webContents;
    return contents && typeof contents === "object" ? contents : null;
  } catch {
    return null;
  }
}

function destroyed(contents) {
  try {
    return typeof contents.isDestroyed === "function" && contents.isDestroyed();
  } catch {
    return true;
  }
}

function executeFrame(frame, contents, script) {
  if (!frame || destroyed(contents)) return;
  try {
    let result;
    if (typeof frame.executeJavaScript === "function") result = frame.executeJavaScript(script);
    else if (contents && typeof contents.executeJavaScript === "function") result = contents.executeJavaScript(script);
    else return;
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // A frame can disappear between the event and executeJavaScript.
  }
}

function cssForHome(homeDir) {
  const home = homeDir ?? os.homedir();
  const key = configCacheKey(home);
  if (cssCache.home === home && cssCache.key === key && typeof cssCache.css === "string") return cssCache.css;
  const { fonts, warnings } = loadFontsConfig(home);
  for (const message of warnings) warn(message);
  const css = buildCustomFontsCss(fonts);
  cssCache = { home, key, css };
  return css;
}

function injectIntoContents(contents, homeDir, suppliedScript) {
  if (!contents || destroyed(contents)) return;
  const home = homeDir ?? contentHome.get(contents) ?? os.homedir();
  const script = suppliedScript ?? buildInjectionScript(cssForHome(home));
  const mainFrame = contents.mainFrame ?? contents;
  executeFrame(mainFrame, contents, script);
  try {
    const frames = typeof contents.allFrames === "function" ? contents.allFrames() : [];
    for (const frame of frames) {
      if (frame && frame !== mainFrame) executeFrame(frame, contents, script);
    }
  } catch {
    // allFrames is optional on older Electron versions.
  }
}

function injectIntoWindow(win, homeDir) {
  const contents = contentsOf(win);
  if (contents !== null) injectIntoContents(contents, homeDir);
}

function registerContents(contents, homeDir) {
  if (!contents || typeof contents !== "object" || destroyed(contents)) return;
  activeContents.add(contents);
  const home = homeDir ?? contentHome.get(contents) ?? os.homedir();
  contentHome.set(contents, home);
  if (hookedContents.has(contents)) return;
  hookedContents.add(contents);
  try {
    if (typeof contents.on === "function") {
      contents.on("did-finish-load", () => {
        try {
          injectIntoContents(contents, contentHome.get(contents));
        } catch {
          // Best effort.
        }
      });
      contents.on("did-frame-finish-load", (_event, frame) => {
        try {
          executeFrame(frame ?? contents.mainFrame ?? contents, contents, buildInjectionScript(cssForHome(contentHome.get(contents))));
        } catch {
          // Best effort.
        }
      });
      contents.on("destroyed", () => activeContents.delete(contents));
    }
  } catch {
    // A mock or closing contents may not support event registration.
  }
  ensureWatchers(home);
}

function allElectronContents() {
  const result = new Set();
  const add = (contents) => {
    if (contents && typeof contents === "object") result.add(contents);
  };
  try {
    for (const contents of electron?.webContents?.getAllWebContents?.() ?? []) add(contents);
  } catch {
    // Ignore unavailable Electron APIs.
  }
  const windowSources = [
    { owner: electron?.BaseWindow, get: electron?.BaseWindow?.getAllWindows },
    { owner: electron?.BrowserWindow, get: electron?.BrowserWindow?.getAllWindows },
  ];
  for (const { owner, get } of windowSources) {
    if (typeof get !== "function") continue;
    try {
      for (const win of get.call(owner) ?? []) {
        add(contentsOf(win));
        try {
          for (const child of win.contentView?.children ?? []) add(contentsOf(child));
        } catch {
          // Ignore malformed view children.
        }
      }
    } catch {
      // Ignore unavailable window APIs.
    }
  }
  return result;
}

function onWebContentsCreated(_event, contents) {
  try {
    registerContents(contents);
    injectIntoContents(contents);
  } catch {
    // Best effort for newly created browser and WebContentsView instances.
  }
}

function ensureElectronHooks() {
  if (electronHookInstalled || !electron?.app || typeof electron.app.on !== "function") return;
  electronHookInstalled = true;
  electronApp = electron.app;
  electronCreatedListener = onWebContentsCreated;
  electron.app.on("web-contents-created", electronCreatedListener);
}

function refreshAllWindows() {
  const contents = new Set(activeContents);
  for (const win of registeredWindows) {
    const current = contentsOf(win);
    if (current) contents.add(current);
  }
  for (const current of allElectronContents()) contents.add(current);
  const scripts = new Map();
  for (const current of contents) {
    try {
      if (destroyed(current)) {
        activeContents.delete(current);
        continue;
      }
      const home = contentHome.get(current) ?? os.homedir();
      if (!scripts.has(home)) scripts.set(home, buildInjectionScript(cssForHome(home)));
      registerContents(current, home);
      injectIntoContents(current, home, scripts.get(home));
    } catch (error) {
      warn(`refresh failed: ${error.message}`);
    }
  }
}

function watchTarget(target, recursive) {
  try {
    const watcher = fs.watch(target, { recursive }, () => {
      if (!watchersStarted) return;
      cssCache.key = null;
      refreshAllWindows();
    });
    watcher.on("error", () => {});
    if (typeof watcher.unref === "function") watcher.unref();
    watchers.push(watcher);
    return true;
  } catch {
    return false;
  }
}

function ensureWatchers(homeDir) {
  const home = homeDir ?? watchHome ?? os.homedir();
  if (watchersStarted) return;
  watchersStarted = true;
  watchHome = home;
  const gemini = path.join(home, ".gemini");
  const configDir = path.join(gemini, "config");
  const themesDir = path.join(gemini, "themes");
  const settingsFile = path.join(gemini, "settings.json");
  const fontsFile = path.join(configDir, "fonts.json");
  // Watch existing files and their parent directories; polling covers files
  // that do not exist yet and atomic replacements of watched files.
  watchTarget(settingsFile, false);
  watchTarget(fontsFile, false);
  watchTarget(configDir, true);
  watchTarget(themesDir, true);
  watchTarget(gemini, false);
  const settings = readJsonFile(settingsFile, []);
  const themePath = themeFile(home, themeIdFromSettings(settings));
  if (themePath !== null) watchTarget(themePath, false);
  lastPollKey = configCacheKey(home);
  pollTimer = setInterval(() => {
    if (!watchersStarted) return;
    try {
      const key = configCacheKey(watchHome);
      if (key !== lastPollKey) {
        lastPollKey = key;
        cssCache.key = null;
        refreshAllWindows();
      }
    } catch {
      // Polling is best effort.
    }
  }, POLL_INTERVAL_MS);
  if (typeof pollTimer.unref === "function") pollTimer.unref();
}

function applyToWindow(win, homeDir) {
  try {
    if (win && typeof win === "object") {
      registeredWindows.add(win);
      if (typeof win.on === "function" && !hookedWindows.has(win)) {
        hookedWindows.add(win);
        win.on("closed", () => registeredWindows.delete(win));
      }
    }
    const contents = contentsOf(win);
    if (contents !== null) registerContents(contents, homeDir);
    ensureElectronHooks();
    ensureWatchers(homeDir);
    injectIntoWindow(win, homeDir);
  } catch (error) {
    warn(`apply failed: ${error.message}`);
  }
}

function register() {
  try {
    ensureElectronHooks();
    for (const contents of allElectronContents()) registerContents(contents);
    ensureWatchers();
    refreshAllWindows();
  } catch (error) {
    warn(`register failed: ${error.message}`);
  }
}

function _resetState() {
  for (const watcher of watchers) {
    try {
      watcher.close();
    } catch {
      // Already closed.
    }
  }
  watchers = [];
  if (pollTimer !== null) clearInterval(pollTimer);
  pollTimer = null;
  if (electronApp && electronCreatedListener && typeof electronApp.off === "function") {
    try {
      electronApp.off("web-contents-created", electronCreatedListener);
    } catch {
      // Ignore a closing app.
    }
  }
  electronApp = null;
  electronCreatedListener = null;
  electronHookInstalled = false;
  registeredWindows = new Set();
  activeContents = new Set();
  hookedContents = new WeakSet();
  hookedWindows = new WeakSet();
  contentHome = new WeakMap();
  watchersStarted = false;
  watchHome = null;
  lastPollKey = null;
  cssCache = { home: null, key: null, css: null };
}

module.exports = {
  FALLBACK_ALIAS,
  DEFAULT_ICON_FALLBACK,
  parseFontsConfig,
  mergeFonts,
  buildFontStack,
  buildCustomFontsCss,
  buildInjectionScript,
  loadFontsConfig,
  configCacheKey,
  applyToWindow,
  register,
  refreshAllWindows,
  _resetState,
};
