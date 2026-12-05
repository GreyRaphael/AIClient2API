import { describe, test } from 'node:test';
import { expect } from './support/harness.mjs';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';

registerHooks({
    resolve(specifier, context, nextResolve) {
        try {
            return nextResolve(specifier, context);
        } catch (error) {
            if (specifier === 'subset-font') {
                return {
                    shortCircuit: true,
                    url: 'data:text/javascript,export default async (buf, text) => Buffer.concat([Buffer.from(buf), Buffer.from(":" + text)]);'
                };
            }
            throw error;
        }
    }
});

const { buildSubset } = await import('../scripts/subset-fontawesome.mjs');

const ROOT = process.cwd();
const STATIC = path.join(ROOT, 'static');
const SUBSET_CSS = path.join(STATIC, 'vendor/fontawesome@6.7.2/fa-subset.css');
const SKIP_DIRS = new Set(['vendor', 'node_modules']);
const SCAN_EXT = new Set(['.html', '.js', '.mjs', '.css']);

/** @param {string} dir @param {string[]} out */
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

function usedTokens() {
    const tokens = new Set();
    for (const file of walk(STATIC)) {
        const text = readFileSync(file, 'utf8');
        for (const match of text.matchAll(/(?<![\w-])fa-([a-z0-9]+(?:-[a-z0-9]+)*)/g)) {
            tokens.add(match[1]);
        }
    }
    return tokens;
}

function hasRule(css, token) {
    return new RegExp(`\\.fa-${token}(?=[,{:]|\\s)`).test(css);
}

describe('Font Awesome 子集', () => {
    /**
     * 回归守护：代码里引用的每个图标都必须真的存在于子集 CSS。
     *
     * 注意这里**不能**依赖 @fortawesome/fontawesome-free 做「该 token 是否是
     * 合法图标名」的过滤 —— 这个 devDependency 已被移除，
     * 早先的写法是 `if (!existsSync(FULL_CSS)) return;`，
     * 于是整个断言在 CI 里恒早退、看起来一直是绿的，实际什么都没校验。
     *
     * 改为直接对照子集 CSS：注入一个不存在的图标名，测试必须失败。
     * 唯一需要排除的是 `fa-subset.css` 这类**文件名**片段（含 "subset"）。
     */
    test('代码中引用的每个图标都存在于子集 CSS', () => {
        const subsetCss = readFileSync(SUBSET_CSS, 'utf8');
        expect(subsetCss.length).toBeGreaterThan(0);

        // 文件名片段不是图标：fa-subset.css 出现在 index.html 的 link 里
        const FILENAME_FRAGMENTS = new Set(['subset']);

        const missing = [...usedTokens()]
            .filter((token) => !FILENAME_FRAGMENTS.has(token))
            .filter((token) => !hasRule(subsetCss, token))
            .sort();

        expect(missing).toEqual([]);
    });

    test('字体文件与子集 CSS 同目录且存在', () => {
        const css = readFileSync(SUBSET_CSS, 'utf8');
        const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]);
        expect(urls.length).toBeGreaterThan(0);
        for (const url of urls) {
            const file = path.join(path.dirname(SUBSET_CSS), url);
            expect(readFileSync(file).length).toBeGreaterThan(0);
        }
    });

    test('--check 模式在干净仓库退出 0 且不修改磁盘文件', async () => {
        const vendorDir = path.dirname(SUBSET_CSS);
        const before = {
            css: readFileSync(SUBSET_CSS),
            solid: readFileSync(path.join(vendorDir, 'fa-solid-subset.woff2')),
            brands: readFileSync(path.join(vendorDir, 'fa-brands-subset.woff2'))
        };

        execFileSync(process.execPath, ['scripts/subset-fontawesome.mjs', '--check'], {
            cwd: ROOT,
            encoding: 'utf8'
        });

        const result = await buildSubset({ check: true });
        expect(result.drift).toEqual([]);
        expect(readFileSync(SUBSET_CSS).equals(before.css)).toBe(true);
        expect(readFileSync(path.join(vendorDir, 'fa-solid-subset.woff2')).equals(before.solid)).toBe(true);
        expect(readFileSync(path.join(vendorDir, 'fa-brands-subset.woff2')).equals(before.brands)).toBe(true);
    });

    test('--check 模式发现缺失图标或资源漂移时退出 1 且不改写文件', async () => {
        const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'fa-check-mismatch-'));
        try {
            mkdirSync(path.join(tmpRoot, 'scripts'), { recursive: true });
            mkdirSync(path.join(tmpRoot, 'static', 'vendor', 'fontawesome@6.7.2'), { recursive: true });
            cpSync(path.join(ROOT, 'scripts', 'subset-fontawesome.mjs'), path.join(tmpRoot, 'scripts', 'subset-fontawesome.mjs'));
            cpSync(path.join(ROOT, 'package.json'), path.join(tmpRoot, 'package.json'));
            cpSync(path.dirname(SUBSET_CSS), path.join(tmpRoot, 'static', 'vendor', 'fontawesome@6.7.2'), { recursive: true });

            const htmlPath = path.join(tmpRoot, 'static', 'index.html');
            writeFileSync(htmlPath, '<i class="fas fa-missing-p2-check-icon"></i>\n');
            const tmpCssPath = path.join(tmpRoot, 'static', 'vendor', 'fontawesome@6.7.2', 'fa-subset.css');
            const beforeCss = readFileSync(tmpCssPath);

            const offlineCheck = await buildSubset({
                check: true,
                staticDir: path.join(tmpRoot, 'static')
            });
            expect(offlineCheck.drift.length).toBeGreaterThan(0);
            expect(readFileSync(tmpCssPath).equals(beforeCss)).toBe(true);

            let exitCode = 0;
            let stderr = '';
            try {
                execFileSync(process.execPath, [path.join(tmpRoot, 'scripts', 'subset-fontawesome.mjs'), '--check'], {
                    cwd: tmpRoot,
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'pipe']
                });
            } catch (err) {
                exitCode = err.status;
                stderr = err.stderr || '';
            }
            expect(exitCode).toBe(1);
            expect(stderr).toContain('missing-p2-check-icon');
            expect(readFileSync(tmpCssPath).equals(beforeCss)).toBe(true);
        } finally {
            rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('--check 模式在有 FA 源码时于内存中比对 CSS 与 woff2 并在漂移时报错不落盘', async () => {
        const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'fa-check-full-'));
        try {
            const faDir = path.join(tmpRoot, 'fa');
            const staticDir = path.join(tmpRoot, 'static');
            mkdirSync(path.join(faDir, 'css'), { recursive: true });
            mkdirSync(path.join(faDir, 'webfonts'), { recursive: true });
            mkdirSync(staticDir, { recursive: true });
            writeFileSync(path.join(faDir, 'package.json'), JSON.stringify({ version: '6.7.2' }));
            writeFileSync(
                path.join(faDir, 'css', 'all.min.css'),
                '@font-face{font-family:"Font Awesome 6 Free";font-weight:900}@font-face{font-family:"Font Awesome 6 Brands";font-weight:400}.fa-check{--fa:"\\f00c"}'
            );
            writeFileSync(path.join(faDir, 'webfonts', 'fa-solid-900.woff2'), 'SOLID');
            writeFileSync(path.join(faDir, 'webfonts', 'fa-brands-400.woff2'), 'BRANDS');
            writeFileSync(path.join(staticDir, 'index.html'), '<i class="fas fa-check"></i>');

            const built = await buildSubset({ check: false, faDir, staticDir });
            expect(built.icons).toBe(1);

            const clean = await buildSubset({ check: true, faDir, staticDir });
            expect(clean.drift).toEqual([]);

            const woff2Path = path.join(built.outDir, 'fa-solid-subset.woff2');
            writeFileSync(woff2Path, 'TAMPERED');
            const dirty = await buildSubset({ check: true, faDir, staticDir });
            expect(dirty.drift.length).toBe(1);
            expect(dirty.drift[0]).toContain('fa-solid-subset.woff2');
            expect(readFileSync(woff2Path, 'utf8')).toBe('TAMPERED');
        } finally {
            rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
