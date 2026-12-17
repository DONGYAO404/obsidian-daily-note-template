import {
	MarkdownView,
	Platform,
	Notice,
	Plugin,
	TFile,
	TFolder,
	normalizePath,
	type Editor,
	type MarkdownFileInfo,
	type TAbstractFile,
} from "obsidian";
import { appendToSection, countCarryOver, itemsFromLines, parseLists, renderItems, replaceSection } from "./daily-list";
import type { ListItem, SectionNames, SyncedLists } from "./daily-list";
import { DEFAULT_SETTINGS, DailyTemplateSettingTab } from "./settings";
import type { DailyTemplateSettings } from "./settings";
import { matchesDateFormat, normalizeTaskLines, renderTemplate } from "./template";
import type { RenderResult } from "./template";
import { moment, type Moment } from "./time";
import { ConfirmModal, DatePickerModal, PreviewModal } from "./ui";

import { CoreBridge, primary, syncBlock } from "./device";

type DailyResult = { file: TFile; cursor: number | null; created: boolean };

interface CoreDailyNotesOptions {
	folder: string;
	format: string;
}

export default class DailyNoteTemplatePlugin extends Plugin {
	settings: DailyTemplateSettings = { ...DEFAULT_SETTINGS };

	readonly isPrimary = primary;
	private bridge = new CoreBridge();
	private creating = new Map<string, Promise<DailyResult | null>>();
	private stopped = false;
	private running = false;
	private finishedDay = "";
	private initialDay = moment().format("YYYY-MM-DD");
	private cursorTimers = new Set<number>();
	private lastEvent = "";
	/** 模板文件缺失的提示只弹一次 */
	private warnedMissingTemplate = false;
	/** 「今天」的日记被修改后，延迟同步模板列表 */
	private syncTimer: number | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new DailyTemplateSettingTab(this.app, this));

		this.addRibbonIcon("calendar-plus", "打开今日日记", () => {
			void this.openDailyNote();
		});

		this.addCommand({
			id: "open-today",
			name: "打开今日日记",
			callback: () => void this.openDailyNote(),
		});

		this.addCommand({
			id: "open-date",
			name: "打开指定日期的日记",
			callback: () => this.pickDate(),
		});

		if (this.isPrimary) this.registerPrimaryCommands();
		this.connectCore();
		this.registerEvent(this.app.workspace.on("file-open", file => this.handleOpened(file)));
		this.registerEvent(this.app.vault.on("modify", file => this.handleModified(file)));
		this.registerEvent(this.app.vault.on("rename", file => this.handleModified(file)));
		this.app.workspace.onLayoutReady(() => {
			if (this.stopped) return;
			this.connectCore();
			void this.tick();
			this.registerInterval(window.setInterval(() => {
				this.connectCore();
				void this.tick();
			}, 15_000));
		});
	}

	private registerPrimaryCommands(): void {
		this.addCommand({
			id: "insert-template",
			name: "把日记模板插入当前笔记",
			editorCallback: (editor: Editor, info: MarkdownFileInfo) => {
				void this.insertTemplate(editor, info);
			},
		});

		this.addCommand({
			id: "rebuild-current",
			name: "用模板重建当前笔记（覆盖正文）",
			callback: () => void this.rebuildCurrent(),
		});

		this.addCommand({
			id: "edit-template",
			name: "编辑日记模板",
			callback: () => void this.editTemplate(),
		});

		this.addCommand({
			id: "preview-template",
			name: "预览模板渲染结果",
			callback: () => void this.previewTemplate(),
		});

		this.addCommand({
			id: "sync-lists",
			name: "从今天的日记同步模板列表",
			callback: () => void this.syncListsNow(),
		});

		this.addCommand({
			id: "fill-gaps",
			name: "补齐最近缺失的日记",
			callback: () => void this.fillGapsNow(),
		});

		this.addCommand({
			id: "sync-time-notes",
			name: "生成 / 更新年、月节点",
			callback: () => void this.syncTimeNotesNow(),
		});

		this.addCommand({
			id: "link-existing",
			name: "给已有日记补上月份链接",
			callback: () => void this.linkExistingNow(),
		});
	}

	private connectCore(): void {
		if (this.stopped) return;
		this.bridge.attach(this.app, {
			getDailyNote: async (day) => {
				const result = await this.resolveDaily(day ?? moment(), true);
				return result?.file ?? null;
			},
			getCurrentFileDateTimestamp: () =>
				this.dateFromFile(this.app.workspace.getActiveFile())?.valueOf() ?? null,
			iterateDailyNotes: (visit) => {
				for (const file of this.app.vault.getMarkdownFiles()) {
					const day = this.dateFromFile(file);
					if (day) visit(file, day.valueOf());
				}
			},
		});
	}

	onunload(): void {
		this.stopped = true;
		this.bridge.detach();
		if (this.syncTimer !== null) window.clearTimeout(this.syncTimer);
		for (const timer of this.cursorTimers) window.clearTimeout(timer);
		this.cursorTimers.clear();
	}

	// 仅记录日期和动作，不保存正文、任务、路径或账号。
	private log(event: string): void {
		if (this.lastEvent === event) return;
		this.lastEvent = event;
		try {
			const key = "daily-note-template:events";
			const events = this.app.loadLocalStorage(key);
			this.app.saveLocalStorage(key, [...(Array.isArray(events) ? events.slice(-49) : []),
				moment().format("YYYY-MM-DD HH:mm:ss") + " " + event]);
		} catch { /* 日志不可用时不阻断打开 */ }
	}

	recentEvents(): string[] {
		const rows = this.app.loadLocalStorage?.("daily-note-template:events");
		return Array.isArray(rows) ? rows.slice(-50).reverse() : [];
	}

	// ─────────────────────────── 设置读写 ───────────────────────────

	async loadSettings(): Promise<void> {
		const loaded = ((await this.loadData()) ?? {}) as Partial<DailyTemplateSettings> & {
			missionHeading?: string;
			urgentHeading?: string;
		};

		// 旧版本只有「紧急任务」一个任务区块：迁移成 Urgent mission，Mission 用默认名
		if (loaded.urgentHeading === undefined) {
			if (typeof loaded.missionHeading === "string" && loaded.missionHeading.trim()) {
				loaded.urgentHeading = loaded.missionHeading;
			}
			loaded.missionHeading = "Mission";
		}

		this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
		if (this.settings.synced && !Array.isArray(this.settings.synced.urgent)) {
			this.settings.synced.urgent = [];
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	// ─────────────────────────── 路径 / 日期 ───────────────────────────

	/** Obsidian「日记」核心插件的配置（用户可能没装或没启用） */
	getCoreDailyNotesOptions(): CoreDailyNotesOptions | null {
		const internal = (
			this.app as unknown as {
				internalPlugins?: {
					getPluginById?: (
						id: string
					) => { instance?: { options?: Record<string, unknown> } } | null;
				};
			}
		).internalPlugins;
		const options = internal?.getPluginById?.("daily-notes")?.instance?.options;
		if (!options) return null;
		const folder = typeof options.folder === "string" ? options.folder : "";
		const format =
			typeof options.format === "string" && options.format.trim() !== ""
				? options.format.trim()
				: "YYYY-MM-DD";
		return { folder, format };
	}

	/** 当前实际使用的日记文件夹（相对仓库根目录，根目录返回空字符串） */
	getFolder(): string {
		const core = this.settings.useCoreDailyNotes ? this.getCoreDailyNotesOptions() : null;
		// 核心日记默认目录为空，不能让它盖掉插件的日记目录。
		const raw = core?.folder.trim() || this.settings.folder;
		const trimmed = (raw ?? "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
		if (!trimmed || trimmed === ".") return "";
		const folder = normalizePath(trimmed).replace(/^\/+|\/+$/g, "");
		// 仅自动解析默认目录。显式指定的路径和已有的顶层目录优先。
		if (this.settings.useCoreDailyNotes && !core?.folder.trim() &&
			folder === DEFAULT_SETTINGS.folder && !this.app.vault.getAbstractFileByPath(folder)) {
			const candidates = this.app.vault.getAllLoadedFiles().filter(
				item => item instanceof TFolder && item.name === folder
			);
			if (candidates.length === 1) return candidates[0].path;
		}
		return folder;
	}

	getDateFormat(): string {
		const core = this.settings.useCoreDailyNotes ? this.getCoreDailyNotesOptions() : null;
		const format = core ? core.format : this.settings.dateFormat;
		return format && format.trim() !== "" ? format.trim() : "YYYY-MM-DD";
	}

	/** 某一天的日记路径（可能包含子文件夹，例如 YYYY/MM/DD） */
	getNotePath(day?: Moment): string {
		const target = day ?? moment();
		const folder = this.getFolder();
		const name = target.format(this.getDateFormat());
		const relative = folder ? `${folder}/${name}.md` : `${name}.md`;
		return normalizePath(relative);
	}

	/** 给设置页展示用的路径示例 */
	pathExample(day?: Moment): string {
		try {
			return this.getNotePath(day);
		} catch {
			return "（格式有误）";
		}
	}

	/** 文件夹只决定新建位置。归档后按日期格式匹配路径末尾，例如 YYYY/MM/DD。 */
	dateFromFile(file: TFile | null): Moment | null {
		if (!file || file.extension.toLowerCase() !== "md") return null;
		const format = this.getDateFormat();
		const suffix = file.path.slice(0, -3).split("/").slice(-format.split("/").length).join("/");
		if (!matchesDateFormat(suffix, format)) return null;
		const day = moment(suffix, format, true);
		return day.isValid() ? day : null;
	}

	isDailyNotePath(file: TFile | null): boolean {
		return this.dateFromFile(file) !== null;
	}

	private matchesFor(day: Moment): TFile[] {
		const name = day.format(this.getDateFormat()) + ".md";
		return this.app.vault.getMarkdownFiles().filter(file =>
			file.path === name || file.path.endsWith("/" + name));
	}

	private findDaily(day: Moment): TFile | undefined {
		const matches = this.matchesFor(day);
		return matches.length === 1 ? matches[0] : undefined;
	}

	// ─────────────────────────── 模板读取与渲染 ───────────────────────────

	/** 读取模板正文：优先模板文件，读不到时退回内置文本 */
	async getTemplateText(): Promise<string> {
		if (this.settings.templateSource === "file") {
			const path = this.settings.templateFile.trim();
			if (path) {
				const target = this.app.vault.getAbstractFileByPath(normalizePath(path));
				if (target instanceof TFile) {
					try {
						return await this.app.vault.cachedRead(target);
					} catch (error) {
						console.error("[日记模板] 读取模板文件失败", error);
						new Notice("读取模板文件失败，这次使用内置模板。");
					}
				} else if (!this.warnedMissingTemplate) {
					this.warnedMissingTemplate = true;
					new Notice(`模板文件不存在：${path}，暂时使用内置模板。`);
				}
			}
		}
		return this.settings.templateContent;
	}

	async renderFor(day: Moment, notePath: string): Promise<RenderResult> {
		const template = await this.getTemplateText();
		const folder = notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "";
		const title = notePath.slice(notePath.lastIndexOf("/") + 1).replace(/\.md$/i, "");

		const lists = await this.resolveLists(day);
		// 待办：完整镜像，复选框统一还原成未勾选
		const todoItems = this.settings.syncTodo
			? lists.todo
			: itemsFromLines(normalizeTaskLines(this.settings.recurringTasks));
		// 任务 / 紧急任务：共用一套规则，只带未完成的
		const missionItems = this.settings.syncMission ? lists.mission : [];
		const urgentItems = this.settings.syncMission ? lists.urgent : [];

		const timeNotes = this.settings.enableTimeNotes;
		return renderTemplate(template, {
			date: day.toDate(),
			title,
			folder,
			todoText: renderItems(todoItems),
			missionText: renderItems(missionItems, { dropChecked: true }),
			urgentText: renderItems(urgentItems, { dropChecked: true }),
			todoHeading: this.settings.todoHeading || "To-do list",
			missionHeading: this.settings.missionHeading || "Mission",
			urgentHeading: this.settings.urgentHeading || "Urgent mission",
			monthLink: timeNotes ? `[[${this.linkTarget(this.getMonthNotePath(day))}]]` : "",
			yearLink: timeNotes ? `[[${this.linkTarget(this.getYearNotePath(day))}]]` : "",
			injectLists: this.settings.injectTasksWithoutPlaceholder,
			format: (date: Date, pattern: string) => moment(date).format(pattern),
		});
	}

	// ─────────────────────────── 列表同步 ───────────────────────────

	sectionNames(): SectionNames {
		return {
			todo: this.settings.todoHeading.trim() || "To-do list",
			mission: this.settings.missionHeading.trim() || "Mission",
			urgent: this.settings.urgentHeading.trim() || "Urgent mission",
		};
	}

	/** 给设置页用：当前同步状态摘要 */
	syncSummary(): {
		source: string;
		date: string;
		counts: { todo: number; mission: number; urgent: number };
	} | null {
		const synced = this.settings.synced;
		if (!synced) return null;
		return {
			source: synced.sourcePath,
			date: synced.sourceDate,
			counts: countCarryOver(synced),
		};
	}

	/** 生成某天的日记时，列表从哪里来：优先读「这一天之前最近的一篇日记」 */
	private async resolveLists(
		day: Moment
	): Promise<{ todo: ListItem[]; mission: ListItem[]; urgent: ListItem[] }> {
		const fromNote = await this.readListsBefore(day);
		if (fromNote) return fromNote;

		const synced: SyncedLists | null = this.settings.synced;
		if (synced) {
			return {
				todo: synced.todo ?? [],
				mission: synced.mission ?? [],
				urgent: synced.urgent ?? [],
			};
		}

		return {
			todo: itemsFromLines(normalizeTaskLines(this.settings.recurringTasks)),
			mission: [],
			urgent: [],
		};
	}

	private async readListsBefore(
		day: Moment
	): Promise<{ todo: ListItem[]; mission: ListItem[]; urgent: ListItem[] } | null> {
		const names = this.sectionNames();
		const candidates: Array<{ file: TFile; date: Moment }> = [];

		for (const file of this.app.vault.getMarkdownFiles()) {
			const date = this.dateFromFile(file);
			if (!date || !date.isBefore(day, "day")) continue;
			candidates.push({ file, date });
		}
		candidates.sort((a, b) => b.date.valueOf() - a.date.valueOf());

		for (const candidate of candidates.slice(0, 3)) {
			try {
				if (this.matchesFor(candidate.date).length > 1) {
					this.log(candidate.date.format("YYYY-MM-DD") + " 同名日记无法唯一确定，跳过继承");
					continue;
				}
				const parsed = parseLists(await this.app.vault.cachedRead(candidate.file), names);
				if (parsed.found.todo || parsed.found.mission || parsed.found.urgent) {
					return { todo: parsed.todo, mission: parsed.mission, urgent: parsed.urgent };
				}
			} catch (error) {
				console.error("[日记模板] 读取上一篇日记失败", candidate.file.path, error);
			}
		}
		return null;
	}

	/** 从今天的日记同步两个列表（启动、打开、手动命令时调用） */
	async syncFromToday(force = false): Promise<boolean> {
		const file = this.findDaily(moment());
		if (!(file instanceof TFile)) return false;
		return this.syncFromFile(file, force);
	}

	async syncFromFile(file: TFile, force = false): Promise<boolean> {
		const date = this.dateFromFile(file);
		if (!date) return false;

		const key = date.format("YYYY-MM-DD");
		const stored = this.settings.synced;
		// 只接受「不比已有状态更旧」的来源，避免旧笔记覆盖新状态
		if (!force && stored && key < stored.sourceDate) return false;

		try {
			const parsed = parseLists(await this.app.vault.cachedRead(file), this.sectionNames());
			// 这篇日记里没有目标区块（例如刚剪掉标题）时，不覆盖已有状态
			if (!force && !parsed.found.todo && !parsed.found.mission) return false;

			const next: SyncedLists = {
				todo: parsed.todo,
				mission: parsed.mission,
				urgent: parsed.urgent,
				sourcePath: file.path,
				sourceDate: key,
				updatedAt: Date.now(),
			};
			// 内容没变就不写 data.json：坚果云/Obsidian Sync 这类同步下，
			// 频繁重写同一个配置文件会放大冲突概率
			if (stored && this.sameSyncedLists(stored, next)) return true;

			this.settings.synced = next;
			await this.saveSettings();
			return true;
		} catch (error) {
			console.error("[日记模板] 同步列表失败", error);
			return false;
		}
	}

	private sameSyncedLists(a: SyncedLists, b: SyncedLists): boolean {
		return (
			a.sourcePath === b.sourcePath &&
			a.sourceDate === b.sourceDate &&
			JSON.stringify(a.todo) === JSON.stringify(b.todo) &&
			JSON.stringify(a.mission ?? []) === JSON.stringify(b.mission ?? []) &&
			JSON.stringify(a.urgent ?? []) === JSON.stringify(b.urgent ?? [])
		);
	}

	private handleModified(file: TAbstractFile): void {
		if (!(file instanceof TFile)) return;
		if (!this.isPrimary || this.stopped) return;

		const date = this.dateFromFile(file);
		if (!date || !date.isSame(moment(), "day")) return; // 只跟「今天」的日记同步

		if (this.syncTimer !== null) window.clearTimeout(this.syncTimer);
		this.syncTimer = window.setTimeout(() => {
			this.syncTimer = null;
			if (this.findDaily(date) === file) void this.syncFromFile(file);
		}, 700);
	}

	private async syncListsNow(): Promise<void> {
		const file = this.findDaily(moment());
		if (!(file instanceof TFile)) {
			new Notice(`还没有今天的日记（${this.getNotePath(moment())}）。`);
			return;
		}
		const ok = await this.syncFromToday(true);
		new Notice(
			ok ? "已从今天的日记同步待办与紧急任务。" : "同步失败，请查看开发者控制台。"
		);
	}

	// ─────────────────────────── 年 / 月节点 ───────────────────────────

	/** 链接目标：取文件名（不含 .md），Obsidian 会按最短路径解析 */
	private linkTarget(path: string): string {
		return path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
	}

	private timeNoteFolder(): string {
		const raw = (this.settings.timeNoteFolder ?? "").trim().replace(/^\/+|\/+$/g, "");
		if (!raw) return this.getFolder();
		return normalizePath(raw).replace(/^\/+|\/+$/g, "");
	}

	getMonthNotePath(day: Moment): string {
		const folder = this.timeNoteFolder();
		const name = day.format(this.settings.monthNoteFormat.trim() || "YYYY-MM");
		const expected = normalizePath(folder ? `${folder}/${name}.md` : `${name}.md`);
		if (this.app.vault.getAbstractFileByPath(expected)) return expected;
		return this.app.vault.getMarkdownFiles().find(f => f.path === name + ".md" ||
			f.path.endsWith("/" + name + ".md"))?.path ?? expected;
	}

	getYearNotePath(day: Moment): string {
		const folder = this.timeNoteFolder();
		const name = day.format(this.settings.yearNoteFormat.trim() || "YYYY");
		const expected = normalizePath(folder ? `${folder}/${name}.md` : `${name}.md`);
		if (this.app.vault.getAbstractFileByPath(expected)) return expected;
		return this.app.vault.getMarkdownFiles().find(f => f.path === name + ".md" ||
			f.path.endsWith("/" + name + ".md"))?.path ?? expected;
	}

	async syncTimeNotesNow(): Promise<void> {
		if (!this.settings.enableTimeNotes) {
			new Notice("年/月节点功能已关闭。");
			return;
		}
		await this.ensureTimeNotes(moment());
		new Notice(
			`已更新年/月节点：${this.getYearNotePath(moment())}、${this.getMonthNotePath(moment())}`
		);
	}

	/** 给所有已有日记补上「所属月份」链接，并把年/月节点的清单整理成有序的 */
	async linkExistingNotes(): Promise<{ total: number; linked: number }> {
		if (!this.isPrimary || !this.settings.enableTimeNotes) return { total: 0, linked: 0 };

		const entries: Array<{ file: TFile; date: Moment }> = [];
		for (const file of this.app.vault.getMarkdownFiles()) {
			const date = this.dateFromFile(file);
			if (date) entries.push({ file, date });
		}
		entries.sort((a, b) => a.date.valueOf() - b.date.valueOf());

		// 1) 每篇日记补上「所属月份」
		let linked = 0;
		for (const entry of entries) {
			const monthLink = `[[${this.linkTarget(this.getMonthNotePath(entry.date))}]]`;
			if (await this.appendToNote(entry.file.path, `所属月份：${monthLink}`)) linked += 1;
		}

		// 2) 按月重建「## 日记」清单（升序、含所有文件夹里的日记）
		const byMonth = new Map<string, Array<{ file: TFile; date: Moment }>>();
		for (const entry of entries) {
			const key = entry.date.format("YYYY-MM");
			const list = byMonth.get(key);
			if (list) list.push(entry);
			else byMonth.set(key, [entry]);
		}

		const monthsByYear = new Map<string, string[]>();

		for (const [key, list] of byMonth) {
			list.sort((a, b) => a.date.valueOf() - b.date.valueOf());
			const first = list[0];
			if (!first) continue;
			await this.ensureTimeNotes(first.date);

			const monthPath = this.getMonthNotePath(first.date);
			const monthFile = this.app.vault.getAbstractFileByPath(monthPath);
			if (monthFile instanceof TFile) {
				const lines = list.map((entry) => `- [[${this.linkTarget(entry.file.path)}]]`);
				await this.app.vault.process(monthFile, (data) =>
					replaceSection(data, "日记", lines)
				);
			}

			const year = first.date.format("YYYY");
			const months = monthsByYear.get(year) ?? [];
			if (!months.includes(key)) months.push(key);
			monthsByYear.set(year, months);
		}

		// 3) 年节点的「## 月份」清单也重排一次
		for (const [year, months] of monthsByYear) {
			const yearPath = this.getYearNotePath(moment(`${year}-01-01`, "YYYY-MM-DD"));
			const yearFile = this.app.vault.getAbstractFileByPath(yearPath);
			if (!(yearFile instanceof TFile)) continue;
			months.sort();
			await this.app.vault.process(yearFile, (data) =>
				replaceSection(
					data,
					"月份",
					months.map((monthKey) => `- [[${monthKey}]]`)
				)
			);
		}

		return { total: entries.length, linked };
	}

	async linkExistingNow(): Promise<void> {
		if (!this.settings.enableTimeNotes) {
			new Notice("年/月节点功能已关闭。");
			return;
		}
		new Notice("正在为已有日记补月份链接…");
		const { total, linked } = await this.linkExistingNotes();
		new Notice(`已检查 ${total} 篇日记，补上 ${linked} 个「所属月份」链接。`);
	}

	/** 确保这一天所属的年节点、月节点存在，并接好链接 */
	async ensureTimeNotes(day: Moment): Promise<void> {
		if (!this.isPrimary || this.stopped || !this.settings.enableTimeNotes) return;

		try {
			const yearPath = this.getYearNotePath(day);
			const monthPath = this.getMonthNotePath(day);
			const yearLink = `[[${this.linkTarget(yearPath)}]]`;
			const monthLink = `[[${this.linkTarget(monthPath)}]]`;

			await this.ensureNoteExists(yearPath, () => this.buildYearNote(day));
			await this.ensureNoteExists(monthPath, () => this.buildMonthNote(day, yearLink));

			// 月节点 → 年节点
			await this.appendToNote(monthPath, `所属年份：${yearLink}`);
			// 年节点 → 月节点
			await this.appendToSectionOf(yearPath, "月份", `- ${monthLink}`);
			// 月节点 → 当月每一篇日记
			for (const file of this.daysInMonth(day)) {
				await this.appendToSectionOf(monthPath, "日记", `- [[${this.linkTarget(file.path)}]]`);
			}
		} catch (error) {
			console.error("[日记模板] 生成年/月节点失败", error);
		}
	}

	private buildYearNote(day: Moment): string {
		return `# ${day.format("YYYY年")}\n\n## 月份\n`;
	}

	private buildMonthNote(day: Moment, yearLink: string): string {
		return `# ${day.format("YYYY年M月")}\n\n所属年份：${yearLink}\n\n## 日记\n`;
	}

	private async ensureNoteExists(path: string, build: () => string): Promise<TFile | null> {
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) return existing;
		if (existing) return null;

		const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
		try {
			if (dir) await this.ensureFolder(dir);
			return await this.app.vault.create(path, build());
		} catch (error) {
			console.error("[日记模板] 创建节点失败", path, error);
			return null;
		}
	}

	/** 在文件末尾补一行（已存在则不写盘），返回是否改动 */
	private async appendToNote(path: string, line: string): Promise<boolean> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return false;

		const current = await this.app.vault.cachedRead(file);
		if (current.includes(line)) return false;

		await this.app.vault.process(file, (data) => {
			if (data.includes(line)) return data;
			const base = data.replace(/\s*$/, "");
			return base ? `${base}\n\n${line}\n` : `${line}\n`;
		});
		return true;
	}

	/** 在某个标题区块末尾补一行（已存在则不写盘） */
	private async appendToSectionOf(path: string, heading: string, line: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;

		const current = await this.app.vault.cachedRead(file);
		const next = appendToSection(current, heading, line);
		if (next === current) return; // 已经在了，不产生一次多余的文件写入

		await this.app.vault.process(file, (data) => appendToSection(data, heading, line));
	}

	/** 当月已有的日记，按日期升序 */
	private daysInMonth(day: Moment): TFile[] {
		const target = day.format("YYYY-MM");
		const found: Array<{ file: TFile; date: Moment }> = [];

		for (const file of this.app.vault.getMarkdownFiles()) {
			const date = this.dateFromFile(file);
			if (!date || date.format("YYYY-MM") !== target) continue;
			found.push({ file, date });
		}
		found.sort((a, b) => a.date.valueOf() - b.date.valueOf());
		return found.map((entry) => entry.file);
	}

	// ─────────────────────────── 自动补建 ───────────────────────────

	creationBlock(): string | null {
		if (this.stopped) return "插件已停用";
		if (!this.isPrimary) return "子版只打开已有日记，请等待主电脑创建并同步";
		return syncBlock(this.app, moment().startOf("day").valueOf());
	}

	/** 同步没结束就下次再试。跨天只补建，不打断当前编辑。 */
	private async tick(): Promise<void> {
		const today = moment();
		const key = today.format("YYYY-MM-DD");
		if (this.stopped || this.running || this.finishedDay === key) return;
		this.running = true;
		try {
			const existing = this.matchesFor(today);
			if (existing.length > 1) {
				this.log(key + " 同日多文件，暂停自动处理");
				return;
			}
			const mode = this.settings.autoOpenMode;
			if (!existing.length && !this.isPrimary) {
				if (mode !== "daily" || key !== this.initialDay || this.settings.lastOpenDate === key) {
					this.finishedDay = key;
				}
				return;
			}
			let created = false;
			if (this.isPrimary) {
				const reason = this.creationBlock();
				if (!existing.length && this.settings.autoCreateDailyNote && reason) {
					this.log(key + " " + reason);
					return;
				}
				await this.syncFromToday();
				const result = await this.ensureDailyNotes();
				created = result.todayCreated;
				if (this.settings.autoCreateDailyNote && !this.findDaily(today) &&
					this.settings.lastAutoCreateDate !== key) return;
			}
			this.finishedDay = key;
			if (this.stopped || key !== this.initialDay || mode === "off" ||
				(mode === "created" && !created) || this.settings.lastOpenDate === key) return;
			const file = this.findDaily(today);
			if (file) await this.app.workspace.getLeaf(false).openFile(file);
		} catch (error) {
			console.error("[日记模板] 自动处理失败", error);
			this.log(key + " 自动处理失败");
		} finally {
			this.running = false;
		}
	}

	/**
	 * 自动补建：把「上一篇日记」到今天之间缺的日子补上（含今天）。
	 * 只向前补，不翻旧账——历史空档需要手动「补齐」，删掉的旧日记也不会被重建。
	 * 往回最多补 backfillMaxDays 天。
	 */
	async ensureDailyNotes(): Promise<{ total: number; todayCreated: boolean }> {
		const result = { total: 0, todayCreated: false };
		if (!this.settings.autoCreateDailyNote || this.creationBlock()) return result;

		const today = moment().startOf("day");
		const existing = this.collectDailyDates(today);

		if (existing.length === 0) {
			// 还没有任何日记：只建今天，不往回追溯
			await this.createIfMissing(today.clone(), result);
		} else {
			const last = existing[existing.length - 1] as Moment;
			const floor = today.clone().subtract(this.backfillLimit() - 1, "days");
			let cursor = last.clone().add(1, "day");
			if (cursor.isBefore(floor, "day")) cursor = floor.clone();
			while (cursor.isSameOrBefore(today, "day")) {
				await this.createIfMissing(cursor.clone(), result);
				cursor.add(1, "day");
			}
		}

		await this.finishBackfill(today, result);
		return result;
	}

	/** 手动补齐：把最近 N 天内所有空档（包括更早的历史缺口）一次补上 */
	async fillGapsInWindow(): Promise<number> {
		if (this.creationBlock()) return 0;
		const result = { total: 0, todayCreated: false };
		const today = moment().startOf("day");
		const existing = this.collectDailyDates(today);
		if (existing.length === 0) return 0;

		const floor = today.clone().subtract(this.backfillLimit() - 1, "days");
		const earliest = existing[0] as Moment;
		const start = earliest.isAfter(floor, "day") ? earliest.clone() : floor.clone();

		for (const day = start.clone(); day.isSameOrBefore(today, "day"); day.add(1, "day")) {
			await this.createIfMissing(day.clone(), result);
		}
		await this.finishBackfill(today, result);
		return result.total;
	}

	private backfillLimit(): number {
		return Math.max(1, Math.min(366, Math.floor(this.settings.backfillMaxDays) || 1));
	}

	private async createIfMissing(
		day: Moment,
		result: { total: number; todayCreated: boolean }
	): Promise<boolean> {
		const key = day.format("YYYY-MM-DD");
		const todayKey = moment().format("YYYY-MM-DD");

		// 今天被主动删掉后，当天不再反复重建
		if (this.settings.lastAutoCreateDate === key) return false;

		if (this.matchesFor(day).length) return false;
		const resolved = await this.resolveDaily(day, false);
		if (!resolved) throw new Error("暂缓补建 " + key);
		if (!resolved.created) return false;
		result.total += 1;
		if (key === todayKey) result.todayCreated = true;
		return true;
	}

	private async finishBackfill(today: Moment, result: { total: number }): Promise<void> {
		if (this.findDaily(today)) {
			await this.markAutoCreated(today.format("YYYY-MM-DD"));
		}
		if (result.total > 0) {
			new Notice(`已按模板补建 ${result.total} 篇日记。`);
		}
	}

	async fillGapsNow(): Promise<void> {
		const reason = this.creationBlock();
		if (reason) { new Notice(reason); return; }
		try {
			const count = await this.fillGapsInWindow();
			if (count === 0) new Notice("最近的日子没有缺口。");
		} catch {
			new Notice("补建暂停，请在同步完成后重试。");
		}
	}

	/** 仓库里已有的日记日期（只算今天及以前），升序 */
	private collectDailyDates(today: Moment): Moment[] {
		const dates: Moment[] = [];
		for (const file of this.app.vault.getMarkdownFiles()) {
			const date = this.dateFromFile(file);
			if (!date || date.isAfter(today, "day")) continue;
			dates.push(date);
		}
		dates.sort((a, b) => a.valueOf() - b.valueOf());
		return dates;
	}

	private async markAutoCreated(key: string): Promise<void> {
		if (this.settings.lastAutoCreateDate === key) return;
		this.settings.lastAutoCreateDate = key;
		await this.saveSettings();
	}

	private async markAutoOpened(key: string): Promise<void> {
		if (this.settings.lastOpenDate === key) return;
		this.settings.lastOpenDate = key;
		await this.saveSettings();
	}

	// ─────────────────────────── 打开 / 创建日记 ───────────────────────────

	async openDailyNote(day: Moment = moment()): Promise<void> {
		const result = await this.resolveDaily(day.clone(), true);
		if (!result || this.stopped) return;
		await this.app.workspace.getLeaf(false).openFile(result.file);
		if (result.created) this.placeCursor(result.file, result.cursor);
	}

	private existing(day: Moment, notify: boolean): DailyResult | null | undefined {
		const files = this.matchesFor(day);
		if (files.length === 0) return undefined;
		if (files.length > 1) {
			const message = day.format("YYYY-MM-DD") + " 有多篇同名日记，已暂停创建。";
			if (notify) new Notice(message + "\n" + files.map(file => file.path).join("\n"), 9000);
			this.log(message);
			return null;
		}
		return { file: files[0], cursor: null, created: false };
	}

	/** 所有创建入口共用同一把按日期区分的锁。绝不改写已存在的日记。 */
	private async resolveDaily(day: Moment, notify: boolean): Promise<DailyResult | null> {
		if (this.stopped) return null;
		const key = day.format("YYYY-MM-DD");
		const existing = this.existing(day, notify);
		if (existing !== undefined) {
			if (existing && existing.file.path !== this.getNotePath(day)) this.log(key + " 打开归档日记");
			return existing;
		}
		const pending = this.creating.get(key);
		if (pending) return pending;
		const reason = this.creationBlock() || (key === this.settings.lastAutoCreateDate
			? "这天已有创建记录，文件可能正在移动或同步，已暂停重建" : null);
		if (reason) {
			if (notify) new Notice(reason);
			this.log(key + " " + reason);
			return null;
		}
		const task = this.createDailyNote(day, this.getNotePath(day));
		this.creating.set(key, task);
		try {
			return await task;
		} catch (error) {
			const found = this.existing(day, notify);
			if (found) return found;
			console.error("[日记模板] 创建失败", error);
			this.log(key + " 创建失败");
			if (notify) new Notice(key + " 暂时无法创建，请检查同步状态。");
			return null;
		} finally {
			this.creating.delete(key);
		}
	}

	private async createDailyNote(day: Moment, path: string): Promise<DailyResult | null> {
		if (this.creationBlock()) return null;
		const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
		if (dir) await this.ensureFolder(dir);
		const rendered = await this.renderFor(day, path);
		// 渲染期间同步可能已落盘，最终检查与 create 之间不再 await。
		const found = this.existing(day, false);
		if (found !== undefined) return found;
		if (this.creationBlock()) return null;
		const file = await this.app.vault.create(path, rendered.content);
		this.log(day.format("YYYY-MM-DD") + " 主版创建");
		if (!this.stopped && day.isSame(moment(), "day")) await this.markAutoCreated(day.format("YYYY-MM-DD"));
		await this.ensureTimeNotes(day);
		return { file, cursor: rendered.cursorOffset, created: true };
	}

	async ensureFolder(path: string): Promise<void> {
		const normalized = normalizePath(path).replace(/^\/+|\/+$/g, "");
		if (!normalized) return;
		let current = "";
		for (const segment of normalized.split("/")) {
			current = current ? `${current}/${segment}` : segment;
			const node = this.app.vault.getAbstractFileByPath(current);
			if (node instanceof TFolder) continue;
			if (node) throw new Error(`路径已被文件占用：${current}`);
			await this.app.vault.createFolder(current);
		}
	}

	// 同步中的文件也可能短暂为空。自动模板只在 vault.create 时一次性写入。
	private handleOpened(file: TFile | null): void {
		if (!file || this.stopped) return;
		const date = this.dateFromFile(file);
		if (!date?.isSame(moment(), "day")) return;
		if (this.isPrimary && this.findDaily(date) === file) void this.syncFromFile(file);
		void this.markAutoOpened(date.format("YYYY-MM-DD"));
	}

	/** 把光标放到 {{cursor}} 的位置（编辑器可能还没就绪，所以重试几次） */
	private placeCursor(file: TFile, offset: number | null, attempt = 0): void {
		if (offset === null || this.stopped) return;
		const timer = window.setTimeout(
			() => {
				this.cursorTimers.delete(timer);
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view || view.file?.path !== file.path) {
					if (attempt < 4) this.placeCursor(file, offset, attempt + 1);
					return;
				}
				const value = view.editor.getValue();
				if (!value) {
					if (attempt < 4) this.placeCursor(file, offset, attempt + 1);
					return;
				}
				const end = Math.min(offset, value.length);
				const before = value.slice(0, end);
				const line = before.split("\n").length - 1;
				const ch = end - (before.lastIndexOf("\n") + 1);
				view.editor.setCursor({ line, ch });
				if (!Platform.isMobile) view.editor.focus();
			},
			attempt === 0 ? 30 : 80
		);
		this.cursorTimers.add(timer);
	}

	// ─────────────────────────── 命令实现 ───────────────────────────

	private pickDate(): void {
		const day = this.dateFromFile(this.app.workspace.getActiveFile()) ?? moment();
		new DatePickerModal(
			this.app,
			"打开指定日期的日记",
			day.format("YYYY-MM-DD"),
			(value) => {
				if (!value) return;
				const parsed = moment(value, "YYYY-MM-DD", true);
				if (!parsed.isValid()) {
					new Notice("日期格式不正确。");
					return;
				}
				void this.openDailyNote(parsed);
			}
		).open();
	}

	private async insertTemplate(editor: Editor, info: MarkdownFileInfo): Promise<void> {
		const file = info.file ?? this.app.workspace.getActiveFile();
		if (file && this.isDailyNotePath(file) && editor.getValue?.().trim()) {
			new Notice("这篇日记已有内容，为避免重复，已取消插入。");
			return;
		}
		const day = this.dateFromFile(file) ?? moment();
		const rendered = await this.renderFor(day, file?.path ?? "未命名.md");
		if (file && this.isDailyNotePath(file) && editor.getValue?.().trim()) return;
		const base = editor.posToOffset(editor.getCursor());
		editor.replaceSelection(rendered.content);
		if (rendered.cursorOffset !== null) {
			const offset = Math.min(base + rendered.cursorOffset, base + rendered.content.length);
			editor.setCursor(editor.offsetToPos(offset));
		}
		editor.focus();
	}

	private async rebuildCurrent(): Promise<void> {
		const file = this.app.workspace.getActiveFile();
		if (!file || file.extension.toLowerCase() !== "md") {
			new Notice("请先打开一篇 Markdown 笔记。");
			return;
		}
		const confirmed = await new Promise<boolean>((resolve) => {
			new ConfirmModal(
				this.app,
				"用模板重建这篇笔记？",
				`「${file.basename}」的全部正文会被模板内容覆盖，且无法撤销。`,
				"覆盖",
				resolve
			).open();
		});
		if (!confirmed) return;

		const day = this.dateFromFile(file) ?? moment();
		const rendered = await this.renderFor(day, file.path);
		await this.app.vault.modify(file, rendered.content);
		this.placeCursor(file, rendered.cursorOffset);
		new Notice("已用模板重建这篇笔记。");
	}

	private async previewTemplate(): Promise<void> {
		const file = this.app.workspace.getActiveFile();
		const day = this.dateFromFile(file) ?? moment();
		const rendered = await this.renderFor(day, file?.path ?? this.getNotePath(day));
		new PreviewModal(this.app, "模板预览", rendered.content).open();
	}

	// ─────────────────────────── 模板文件 ───────────────────────────

	/** 模板文件不存在时按内置模板创建，然后返回该文件 */
	async ensureTemplateFile(): Promise<TFile | null> {
		const raw = this.settings.templateFile.trim() || "模板/日记模板.md";
		const path = normalizePath(raw.endsWith(".md") ? raw : `${raw}.md`);
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) return existing;
		if (existing) {
			new Notice(`模板路径已被文件夹占用：${path}`);
			return null;
		}
		const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
		try {
			if (dir) await this.ensureFolder(dir);
			const body = this.settings.templateContent || "";
			return await this.app.vault.create(path, body);
		} catch (error) {
			console.error("[日记模板] 创建模板文件失败", error);
			new Notice(`创建模板文件失败：${path}`);
			return null;
		}
	}

	async editTemplate(): Promise<void> {
		if (this.settings.templateSource !== "file") {
			this.openSettingsTab();
			new Notice("当前使用「内置文本」模板，已打开设置页。");
			return;
		}
		const file = await this.ensureTemplateFile();
		if (file) {
			await this.app.workspace.getLeaf(false).openFile(file);
		}
	}

	openSettingsTab(): void {
		const appSetting = (
			this.app as unknown as {
				setting?: { open: () => void; openTabById: (id: string) => void };
			}
		).setting;
		if (appSetting) {
			appSetting.open();
			appSetting.openTabById(this.manifest.id);
		}
	}
}
