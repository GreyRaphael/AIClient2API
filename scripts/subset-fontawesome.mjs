#!/usr/bin/env node
/**
 * 生成 Font Awesome 子集（仅包含 static/ 中实际引用的图标），输出到
 * static/vendor/fontawesome@<version>/ 。
 *
 * 旧标记 `<i class="fas fa-xxx">` 保持不变；只是 CSS 与字体被裁剪。
 * 新增/删除图标后需重新运行：npm run vendor:fa
 * 约定：图标类名必须以完整字面量 `fa-xxx` 出现在源码中（动态拼接无法被扫描）。
 *
 * 依赖（devDependencies）：@fortawesome/fontawesome-free、subset-font
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const FA = path.join(ROOT, 'node_modules', '@fortawesome', 'fontawesome-free');
const STATIC = path.join(ROOT, 'static');
const SCAN_EXT = new Set(['.html', '.js', '.mjs', '.ts', '.css']);
const SKIP_DIRS = new Set(['vendor', 'node_modules']);

function walk(dir, out = []) {
    for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) {
            if (!SKIP_DIRS.has(name)) walk(full, out);
        } else if (SCAN_EXT.has(path.extname(name))) {
            out.push(full);
        }
    }
    return out;
}

/** 扫描 static/（不含 vendor）中出现的 fa-xxx 字面量；插件目录里的页面也在 static/ 下 */
export function collectUsedFaTokens(extraDirs = [], staticDir = STATIC) {
    const tokens = new Set();
    const dirs = [staticDir, ...extraDirs];
    for (const dir of dirs) {
        for (const file of walk(dir)) {
            const text = readFileSync(file, 'utf8');
            for (const m of text.matchAll(/(?<![\w-])fa-([a-z0-9]+(?:-[a-z0-9]+)*)/g)) tokens.add(m[1]);
        }
    }
    return tokens;
}

/** 将压缩 CSS 按顶层规则拆分（处理 @font-face / @media 嵌套） */
function splitTopLevelRules(css) {
    const rules = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < css.length; i++) {
        const c = css[i];
        if (c === '{') depth++;
        else if (c === '}') {
            depth--;
            if (depth === 0) {
                rules.push(css.slice(start, i + 1));
                start = i + 1;
            }
        }
    }
    return rules;
}

const GLYPH_RULE = /^\s*((?:\.fa-[a-z0-9-]+,?)+)\{--fa:"\\([0-9a-fA-F]+)"\}\s*$/;

const FILENAME_FRAGMENTS = new Set(['subset']);

function resolveExpectedVersion(faDir) {
    const faPkg = path.join(faDir, 'package.json');
    if (existsSync(faPkg)) return JSON.parse(readFileSync(faPkg, 'utf8')).version;
    const raw = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).devDependencies?.['@fortawesome/fontawesome-free'];
    return raw ? String(raw).replace(/^[^\d]*/, '') : '';
}

function checkOfflineSubset({ used, outDir, version }) {
    const cssPath = path.join(outDir, 'fa-subset.css');
    const relCss = path.relative(ROOT, cssPath);
    if (!existsSync(cssPath)) return { version, icons: 0, unresolved: [], outDir, drift: [`missing: ${relCss}`] };
    const css = readFileSync(cssPath, 'utf8');
    if (!css.trim()) return { version, icons: 0, unresolved: [], outDir, drift: [`empty: ${relCss}`] };

    const drift = [];
    const missingIcons = [...used]
        .filter((token) => !FILENAME_FRAGMENTS.has(token))
        .filter((token) => !new RegExp(`\\.fa-${token}(?=[,{:]|\\s)`).test(css))
        .sort();
    if (missingIcons.length) drift.push(`missing icons in ${relCss}: ${missingIcons.join(', ')}`);

    const fontUrls = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]);
    if (fontUrls.length === 0) drift.push(`no font url() references in ${relCss}`);
    for (const url of fontUrls) {
        const fontPath = path.join(outDir, url);
        if (!existsSync(fontPath) || readFileSync(fontPath).length === 0) {
            drift.push(`missing or empty font: ${path.relative(ROOT, fontPath)}`);
        }
    }
    return { version, icons: used.size, unresolved: [], outDir, drift };
}

export async function buildSubset({ extraDirs = [], check = false, faDir = FA, staticDir = STATIC } = {}) {
    const used = collectUsedFaTokens(extraDirs, staticDir);
    if (!existsSync(path.join(faDir, 'package.json'))) {
        if (!check) {
            throw new Error('Re-building Font Awesome subset requires @fortawesome/fontawesome-free and subset-font. Please install on demand: npm install -D @fortawesome/fontawesome-free subset-font');
        }
        const version = resolveExpectedVersion(faDir);
        const outDir = path.join(staticDir, 'vendor', `fontawesome@${version}`);
        return checkOfflineSubset({ used, outDir, version });
    }
    const subsetFont = (await import('subset-font')).default;
    const version = resolveExpectedVersion(faDir);
    const css = readFileSync(path.join(faDir, 'css', 'all.min.css'), 'utf8').replace(/^\/\*![\s\S]*?\*\//, '');
    const kept = [];
    const codepoints = new Set();
    const resolved = new Set();

    for (const rule of splitTopLevelRules(css)) {
        const glyph = GLYPH_RULE.exec(rule);
        if (glyph) {
            const names = glyph[1].split(',').map(s => s.replace(/^\.fa-/, '')).filter(Boolean);
            const hit = names.filter(n => used.has(n));
            if (hit.length) {
                hit.forEach(n => resolved.add(n));
                kept.push(`${hit.map(n => `.fa-${n}`).join(',')}{--fa:"\\${glyph[2]}"}`);
                codepoints.add(parseInt(glyph[2], 16));
            }
            continue;
        }
        if (rule.startsWith('@font-face')) {
            // 只保留 Solid(900) 与 Brands，且改写为子集 woff2（去掉 ttf 回退）
            if (rule.includes('Font Awesome 6 Brands')) {
                kept.push('@font-face{font-family:"Font Awesome 6 Brands";font-style:normal;font-weight:400;font-display:block;src:url(fa-brands-subset.woff2) format("woff2")}');
            } else if (rule.includes('font-weight:900')) {
                kept.push('@font-face{font-family:"Font Awesome 6 Free";font-style:normal;font-weight:900;font-display:block;src:url(fa-solid-subset.woff2) format("woff2")}');
            }
            continue;
        }
        // 其它基础/工具类规则（fa-spin、fa-fw、fa-2x、动画关键帧 …）原样保留
        kept.push(rule.trim());
    }

    const unresolved = [...used].filter(n => !resolved.has(n) && !css.includes(`.fa-${n}`));
    const text = String.fromCodePoint(...[...codepoints].sort((a, b) => a - b));
    const outDir = path.join(staticDir, 'vendor', `fontawesome@${version}`);
    const header = `/*! Font Awesome Free ${version} subset (${resolved.size} icons) - https://fontawesome.com | Icons: CC BY 4.0, Fonts: SIL OFL 1.1, Code: MIT. Generated by scripts/subset-fontawesome.mjs */\n`;
    const outputs = [
        ['fa-subset.css', Buffer.from(header + kept.join('\n') + '\n')],
        ...await Promise.all([
            ['fa-solid-subset.woff2', 'fa-solid-900.woff2'],
            ['fa-brands-subset.woff2', 'fa-brands-400.woff2']
        ].map(async ([name, src]) => [
            name,
            await subsetFont(readFileSync(path.join(faDir, 'webfonts', src)), text, { targetFormat: 'woff2' })
        ]))
    ];

    const drift = [];
    if (check) {
        for (const [name, expected] of outputs) {
            const target = path.join(outDir, name);
            if (!existsSync(target) || !readFileSync(target).equals(expected)) {
                drift.push(`out of date: ${path.relative(ROOT, target)}`);
            }
        }
        return { version, icons: resolved.size, unresolved, outDir, drift };
    }

    mkdirSync(outDir, { recursive: true });
    for (const [name, buf] of outputs) {
        writeFileSync(path.join(outDir, name), buf);
    }
    return { version, icons: resolved.size, unresolved, outDir, drift };
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
    const check = process.argv.includes('--check');
    const result = await buildSubset({ check });
    if (check) {
        if (result.drift.length) {
            for (const item of result.drift) console.error(`✗ ${item}`);
            console.error('Run: npm run vendor:fa');
            process.exit(1);
        }
        console.log(`Font Awesome ${result.version}: ${result.icons} icons up to date`);
    } else {
        console.log(`Font Awesome ${result.version}: ${result.icons} icons -> ${path.relative(ROOT, result.outDir)}`);
        if (result.unresolved.length) {
            console.log(`(non-glyph fa-* tokens ignored: ${result.unresolved.join(', ')})`);
        }
    }
}
