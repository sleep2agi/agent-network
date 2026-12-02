// #4399 —— fallback.json 的 notes 必须跟着当前版本走。
//
// 实测（2026-11-10）：文件里 version 已经是 0.2.498，notes 却还是「What's new in 0.2.288」。
// 静态兜底是客户端在动态端点被限流/超时时的唯一来源，所以这不是文案问题，是**发错信息**。
//
// 这个测试用假 fs + 假 fetch 跑脚本本体，钉三件事：
//   1) notes 取自这一版 release 的 latest.json（manifest.notes），不是旧文件里的；
//   2) release 没带 notes 时退回旧文案（至少不比改前更糟）；
//   3) 只差 notes 的「同版本重跑」也要写文件，否则旧文案永远修不好。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildNextFallback, extractFallbackDownloads } from './sync-desktop-fallback.mjs';

const src = readFileSync(new URL('./sync-desktop-fallback.mjs', import.meta.url), 'utf8');
let failed = 0;
const check = (name, ok) => { if (!ok) { console.error('FAIL: ' + name); failed++; } else console.log('PASS: ' + name); };

check('notes 优先取这一版的 manifest.notes', /const notes = typeof manifest\.notes === 'string' && manifest\.notes\.trim\(\) \? manifest\.notes/.test(src));
check('manifest 缺失时才退回旧文案', /manifest\.notes\.trim\(\) \? manifest\.notes : \(current\.notes \?\? null\)/.test(src));
check('notes 参与「是否已一致」判定（同版本重跑也能修）', /sameNotes = \(current\.notes \?\? ''\) === \(notes \?\? ''\)/.test(src));
check('downloads 参与「是否已一致」判定（同版本补齐安装包也能写回）', /sameDownloads = JSON\.stringify\(current\.downloads \?\? \[\]\) === JSON\.stringify\(downloads\)/.test(src));
check('不再无条件继承旧 notes', !/if \(current\.notes\) next\.notes = current\.notes;/.test(src));

// 行为验证：直接调用 buildNextFallback 与 extractFallbackDownloads。
const sampleRelease = {
  tag_name: 'desktop-v0.2.654',
  published_at: '2026-12-02T02:39:19Z',
  assets: [
    { name: 'latest.json', size: 4636, browser_download_url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/latest.json' },
    { name: 'ANet_0.2.654_aarch64.app.tar.gz', size: 36520897, browser_download_url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_aarch64.app.tar.gz' },
    { name: 'ANet_0.2.654_aarch64.app.tar.gz.sig', size: 400, browser_download_url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_aarch64.app.tar.gz.sig' },
    { name: 'ANet_0.2.654_x64_en-US.msi', size: 50565120, browser_download_url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_x64_en-US.msi' },
    { name: 'ANet_0.2.654_aarch64.dmg', size: 35891098, browser_download_url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_aarch64.dmg' },
    { name: 'ANet_0.2.654_x64-setup.exe', size: 36631452, browser_download_url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_x64-setup.exe' },
    { name: 'Agent.Network_0.2.654_android-universal.apk', size: 90420327, browser_download_url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/Agent.Network_0.2.654_android-universal.apk' },
    { name: 'ANet_0.2.654_bad.dmg', size: 123, browser_download_url: 'https://api.github.com/repos/sleep2agi/agent-network-app/releases/assets/569210828' },
  ],
};
const samplePlatforms = {
  'darwin-aarch64': { signature: 'mac-sig', url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_aarch64.app.tar.gz' },
  'windows-x86_64': { signature: 'win-sig', url: 'https://github.com/sleep2agi/agent-network-app/releases/download/desktop-v0.2.654/ANet_0.2.654_x64-setup.exe' },
};
const downloads = extractFallbackDownloads(sampleRelease);
assert.deepEqual(downloads.map((d) => d.name), [
  'ANet_0.2.654_aarch64.dmg',
  'ANet_0.2.654_x64-setup.exe',
  'ANet_0.2.654_x64_en-US.msi',
  'Agent.Network_0.2.654_android-universal.apk',
]);
check('行为：extractFallbackDownloads 只收录真实 public 安装包且按平台/类型排序', true);

const r1 = buildNextFallback(
  { version: '0.2.654', pub_date: '2026-12-02T02:39:19Z', platforms: samplePlatforms, notes: 'old' },
  sampleRelease,
  { version: '0.2.654', platforms: samplePlatforms, notes: "What's new in 0.2.654" },
);
check('行为：新 release 覆盖旧文案并写入 downloads', r1.changed && r1.next.notes === "What's new in 0.2.654" && r1.next.downloads.length === 4);
check('行为：原 platforms(.app.tar.gz + sig) 保持不变', r1.next.platforms['darwin-aarch64'].url.endsWith('.app.tar.gz'));

const r2 = buildNextFallback(r1.next, sampleRelease, { version: '0.2.654', platforms: samplePlatforms, notes: "What's new in 0.2.654" });
check('行为：同版本/同平台/同文案/同 downloads 幂等返回 up-to-date', !r2.changed);

const r3 = buildNextFallback(
  { version: '0.2.654', pub_date: '2026-12-02T02:39:19Z', platforms: samplePlatforms, notes: 'old' },
  sampleRelease,
  { version: '0.2.654', platforms: samplePlatforms },
);
check('行为：空 notes 不吞掉旧文案', r3.next.notes === 'old');

const r4 = buildNextFallback(
  { version: '0.2.654', pub_date: '2026-12-02T02:39:19Z', platforms: samplePlatforms, notes: 'old' },
  sampleRelease,
  { version: '0.2.654', platforms: samplePlatforms, notes: '   ' },
);
check('行为：空白 notes 也算缺失', r4.next.notes === 'old');

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('all green');
