import type { App, TFile } from "obsidian";
import type { Moment } from "./time";

// 角色在打包时固定。普通构建和无标记的构建都没有创建权限。
declare const __DNT_PRIMARY__: boolean;
export const primary = typeof __DNT_PRIMARY__ !== "undefined" && __DNT_PRIMARY__;

interface Nutstore {
	isSyncing: boolean;
	sync?: { status?: { lastSyncTime?: number; baseStatusText?: string } };
	settings?: { autoSyncIntervalSeconds?: number };
}

interface Extensions {
	plugins?: { enabledPlugins?: Set<string>; plugins?: Record<string, Nutstore> };
	internalPlugins?: {
		getPluginById?(id: string): { instance?: CoreDaily } | null;
	};
}

interface CoreDaily {
	getDailyNote?(day?: Moment): Promise<TFile | null>;
	getCurrentFileDateTimestamp?(): number | null;
	iterateDailyNotes?(visit: (file: TFile, timestamp: number) => void): void;
}

// 坚果云 1.6.0 在一次同步结束后才更新这个时间，部分失败时也会更新。
// 不主动触发同步，不访问账号、令牌或远程文件。
export function syncBlock(app: App, midnight: number, now = Date.now()): string | null {
	const manager = (app as unknown as Extensions).plugins;
	const sync = manager?.plugins?.["nutstore-sync"];
	if (!sync && !manager?.enabledPlugins?.has("nutstore-sync")) return null;
	const status = sync?.sync?.status;
	const last = status?.lastSyncTime;
	const interval = sync?.settings?.autoSyncIntervalSeconds || 300;
	if (!sync || sync.isSyncing !== false || !last || last < midnight ||
		now - last < 2000 || now - last > Math.max(600, interval * 2) * 1000) {
		return "等待坚果云成功同步，暂不创建日记";
	}
	// 实际状态文本会带绿色对勾。只接受完整的成功提示，排除「部分失败」。
	const label = status?.baseStatusText?.trim() ?? "";
	if (!/^(?:[✅✔✓]\uFE0F?\s*)?(?:同步完成|sync complete(?:d)?)[.!。！]?$/iu.test(label)) {
		return "坚果云尚未确认完全成功，请检查同步状态";
	}
	return null;
}

// Obsidian 1.15 的日记按钮和命令在点击时动态查找 getDailyNote。
// 只接管这一实例，禁用时还原，不改核心插件文件或设置。
export class CoreBridge {
	private target?: CoreDaily;
	private restore: Array<() => void> = [];

	attach(app: App, handlers: Required<CoreDaily>): void {
		const core = (app as unknown as Extensions).internalPlugins?.getPluginById?.("daily-notes")?.instance;
		if (core === this.target) return;
		this.detach();
		if (!core?.getDailyNote) return;
		this.target = core;
		const wrap = <K extends keyof CoreDaily>(key: K) => {
			if (typeof core[key] !== "function") return;
			const original = Object.getOwnPropertyDescriptor(core, key);
			const replacement = handlers[key];
			Object.defineProperty(core, key, { configurable: true, writable: true, value: replacement });
			this.restore.push(() => {
				if (core[key] !== replacement) return;
				if (original) Object.defineProperty(core, key, original);
				else delete core[key];
			});
		};
		wrap("getDailyNote");
		wrap("getCurrentFileDateTimestamp");
		wrap("iterateDailyNotes");
	}

	detach(): void {
		for (const undo of this.restore) undo();
		this.restore = [];
		this.target = undefined;
	}
}
