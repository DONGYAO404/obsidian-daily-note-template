/**
 * 直接加载编译产物 main.js（也就是真正会被放进 Obsidian 插件的文件），
 * 用一个假的 obsidian 模块顶替真实依赖，确认它能被 require、能注册命令、能写出日记。
 */
import { createRequire } from "node:module";
import Module from "node:module";
import assert from "node:assert/strict";
import * as fake from "./fake-obsidian.mjs";

const require = createRequire(import.meta.url);
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
	if (request === "obsidian") return fake;
	return originalLoad.call(this, request, parent, isMain);
};

let bundle, companion;
try {
	bundle = require("../dist/primary/daily-note-template/main.js");
	companion = require("../dist/companion/daily-note-template/main.js");
} finally {
	Module._load = originalLoad;
}

const PluginClass = bundle.default ?? bundle;

assert.equal(typeof PluginClass, "function", "main.js 应当默认导出一个插件类");

const app = fake.createApp({ coreDailyNotes: { folder: "日记", format: "YYYY-MM-DD" } });
const plugin = new PluginClass(app, { id: "daily-note-template" });
await plugin.onload();

assert.equal(app.__commands.length, 10, "应注册 10 个命令");
assert.equal(app.__ribbons.length, 1, "应注册一个左侧图标");
assert.equal(app.__settingTabs.length, 1, "应注册设置页");

await plugin.openDailyNote(fake.moment("2026-11-23", "YYYY-MM-DD"));
const file = app.vault.getAbstractFileByPath("日记/2026-11-23.md");
assert.ok(file, "应创建今日日记");
assert.ok(file.__content.startsWith("# To-do list"), file.__content);
assert.ok(file.__content.includes("- [ ] 喝水 2L"), file.__content);

console.log("  ✓ main.js 可以加载，命令/设置页注册正常，能按模板生成日记");
const readerApp = fake.createApp({ coreDailyNotes: { folder: "", format: "YYYY-MM-DD" } });
readerApp.__data = { autoCreateDailyNote: true, autoApplyOnOpenEmpty: true, autoApplyOnCreate: true };
const reader = new companion.default(readerApp, { id: "daily-note-template" });
await reader.onload();
readerApp.workspace.triggerLayoutReady();
const core = readerApp.internalPlugins.getPluginById("daily-notes").instance;
assert.equal(reader.isPrimary, false);
assert.equal(await core.getDailyNote(), null);
await reader.openDailyNote();
await reader.openDailyNote(fake.moment().subtract(1, "day"));
await reader.ensureDailyNotes();
assert.equal(await reader.fillGapsInWindow(), 0);
assert.equal(readerApp.vault.getFiles().length, 0);
const key = fake.moment().format("YYYY-MM-DD");
const synced = await readerApp.vault.create("归档/" + key + ".md", "");
await reader.openDailyNote();
assert.equal(synced.__content, "");
await readerApp.vault.modify(synced, "- [x] 同步");
assert.equal(await core.getDailyNote(), synced);
assert.equal(readerApp.workspace.activeFile, synced);
assert.equal(readerApp.vault.getFiles().length, 1);
assert.equal(synced.__content, "- [x] 同步");
assert.deepEqual(readerApp.__commands.map(c => c.id), ["open-today", "open-date"]);
console.log("  ✓ 子版无法创建，可打开归档并保留勾选");
console.log("\n产物冒烟测试：通过");
