import { Buffer } from "buffer";
import process from "process";
// Mobile WebView has no Node runtime: vendor mdict code relies on the
// global Buffer / process. Install browser-safe polyfills at the earliest point.
(globalThis as unknown as Record<string, unknown>).Buffer = Buffer;
(globalThis as unknown as Record<string, unknown>).process = process;

import { Plugin } from "obsidian";
import { setDebugLogging } from "./core/debugLog";
import {
	DEFAULT_SETTINGS,
	LinguaNexSettings,
	LinguaNexSettingTab,
	type DictItem,
	type OnlineSourceConfig,
} from "./settings";
import { LinguaNexMdict } from "./core/mdict";
import { scanDir, type ScanResult } from "./core/scanner";
import { DictResources } from "./core/resources";
import { VocabStore, VOCAB_ROOT } from "./core/vocab";
import { EudicService } from "./core/eudic";
import { LookupPanel, type LookupSource } from "./ui/lookupPanel";
import { FeatureBar } from "./ui/featureBar";
import { PdfSelectionHandler } from "./ui/pdfSelection";
import {
	DICT_MANAGER_VIEW,
	VOCAB_REVIEW_VIEW,
	makeDictManagerView,
	makeVocabReviewView,
} from "./ui/views";
import { extractSoundPath, playAudioUrl, playMddAudio, speakTTS } from "./core/audio";
import { YoudaoAPI, FreeDictAPI, buildOnlineDoc } from "./core/onlineDict";
import { translateSentence, buildTranslateDoc } from "./core/translate";
import { ToastManager } from "./core/notice";

export const YOUDao_SOURCE_ID = "__youdao__";
export const FREE_DICT_SOURCE_ID = "__free_dict__";
export const TRANSLATE_SOURCE_ID = "__translate__";

export default class LinguaNexPlugin extends Plugin {
	declare settings: LinguaNexSettings;
	/** 全局 toast 管理：统一时长与去重，卸载时一并收起，杜绝提示长期驻留 */
	readonly toast = new ToastManager();
	vocab: VocabStore;
	readonly youdao = new YoudaoAPI();
	readonly freeDict = new FreeDictAPI();
	readonly eudicService = new EudicService(() => this.settings.eudic);
	loadedDicts: LinguaNexMdict[] = [];
	/** 查词面板懒创建：Obsidian 启动（尤其移动端 WebView）不挂任何面板 DOM，
	 *  彻底避免启动首帧闪一下；只有命令/查词/选中取词首次触发时才创建挂载。 */
	private panel: LookupPanel | null = null;
	private ensurePanel(): LookupPanel {
		if (!this.panel) {
			this.panel = new LookupPanel(this);
			// 首次创建时补齐解释源列表（启动阶段 refreshSources 曾因面板未创建而跳过）
			this.refreshSources();
		}
		return this.panel;
	}
	/** 面板根节点（供选区监听判断选区是否位于面板内，避免面板内选中触发自动查词/工具条） */
	get panelEl(): HTMLElement {
		return this.ensurePanel().rootEl;
	}
	/** 词典书架点击生词本后待打开的复习生词本（VocabReviewView.onOpen 消费） */
	pendingReviewBook = "";
	/** 选中取词工具条懒创建：同样避免启动时挂载 DOM，首次选中文本时才创建 */
	private fbar: FeatureBar | null = null;
	private ensureFbar(): FeatureBar {
		if (!this.fbar) this.fbar = new FeatureBar(this);
		return this.fbar;
	}
	/**
	 * 会话级功能条开关覆盖：null = 跟随设置；true/false = 本次 Obsidian 会话内强制开/关。
	 * 只存内存不落盘 —— 下次启动自动回到设置里的 lookup.showFeatureBar。
	 */
	private fbarSessionOverride: boolean | null = null;
	/** ribbon 图标元素引用：随开关状态切换样式与提示文案 */
	private fbarIcon: HTMLElement | null = null;

	/** 功能条当前是否启用（会话覆盖优先于设置项） */
	get featureBarEnabled(): boolean {
		return this.fbarSessionOverride ?? this.settings.lookup.showFeatureBar;
	}

	/** ribbon / 命令共用的开关入口：切换会话级覆盖并立即生效 */
	toggleFeatureBar(): void {
		const next = !this.featureBarEnabled;
		this.fbarSessionOverride = next;
		this.applyFeatureBarState();
		this.toast.show(next ? "工具条已开启" : "工具条已关闭", { key: "lx-fbar" });
	}

	/** 设置项变更入口：清掉会话覆盖，让开关回归设置值 */
	applyFeatureBarSetting(v: boolean): void {
		this.fbarSessionOverride = null;
		this.settings.lookup.showFeatureBar = v;
		void this.saveSettings();
		this.applyFeatureBarState();
	}

	/** 把当前开关状态推到 FeatureBar 实例与 ribbon 图标上 */
	private applyFeatureBarState(): void {
		const on = this.featureBarEnabled;
		this.ensureFbar().setEnabled(on);
		this.fbarIcon?.toggleClass("lx-ribbon-off", !on);
		this.fbarIcon?.setAttribute(
			"aria-label",
			on ? "LinguaNex 取词工具条（已开启，点击关闭）" : "LinguaNex 取词工具条（已关闭，点击开启）",
		);
	}
	private pdfHandler: PdfSelectionHandler;
	private resourcesByDict = new Map<string, DictResources>();
	private reloading = false;
	private dictsLoaded = false;
	private dictLoadPromise: Promise<void> | null = null;
	private fbarInitTimer: number | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();
		// 调试模式：日志仅内存，开启时记录关键路径，关闭即清空
		setDebugLogging(this.settings.debug?.panel === true);
		// 生词本存放在 vault 内固定目录（懒建目录 + 内存缓存，不阻塞启动）
		this.vocab = new VocabStore(this.app.vault, VOCAB_ROOT, this.manifest.dir ?? "");
		const vocabPrefix = `${VOCAB_ROOT}/vocab/`;
		const onVocabExternalChange = (f: { path?: string } | null) => {
			if (f?.path?.startsWith(vocabPrefix)) this.vocab.invalidate();
		};
		this.registerEvent(this.app.vault.on("modify", onVocabExternalChange));
		this.registerEvent(this.app.vault.on("delete", onVocabExternalChange));
		this.registerEvent(this.app.vault.on("rename", onVocabExternalChange));

		this.pdfHandler = new PdfSelectionHandler(this);
		this.pdfHandler.register();

		// 悬浮窗生命周期：离开单词所在叶子（切换页面/标签）即关闭，防止悬浮窗残留
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				if (this.panel?.visible && this.panel?.floating) this.panel?.hide();
			}),
		);

		this.addRibbonIcon("book-open-check", "LinguaNex 查词", () =>
			this.ensurePanel().toggle(),
		);
		// 第二个 ribbon 是「选中取词工具条」开关（仅本次会话有效）：
		// 之前它挂的是"关闭查词面板"，面板不可见时点下去毫无反应，等同失效。
		this.fbarIcon = this.addRibbonIcon(
			"circle-x",
			"LinguaNex：开关选中取词工具条",
			() => this.toggleFeatureBar(),
		);

		this.addCommand({
			id: "lookup-word",
			name: "打开抽屉查词",
			callback: () => {
				// 命令是独立入口：不受设置中查词模式控制，用哪个命令就用哪种形态
				// 若当前为悬浮形态先收起，再以抽屉形态展示
				const p = this.ensurePanel();
				if (p.floating) p.hide();
				p.show();
			},
		});
		this.addCommand({
			id: "lookup-hover",
			name: "打开悬浮窗查词",
			callback: () => {
				// 命令是独立入口：不受设置中查词模式控制
				// 有选中词则在选区旁悬浮；无选中词则打开悬浮窗供手动输入
				const sel = window.getSelection();
				const text = sel?.toString().trim() ?? "";
				if (text && sel && sel.rangeCount > 0) {
					const rect = sel.getRangeAt(0).getBoundingClientRect();
					if (rect && (rect.width > 0 || rect.height > 0)) {
						void this.ensurePanel().showAt(text, rect);
						return;
					}
				}
				void this.ensurePanel().showFloating();
			},
		});
		this.addCommand({
			id: "close-panel",
			name: "关闭查词面板",
			callback: () => {
				if (this.panel?.visible) this.panel.hide();
			},
		});
		// 与 ribbon 同一动作，交给用户在「设置 → 快捷键」里自行绑定热键；
		// 不预置默认按键，避免占用用户已有的组合键
		this.addCommand({
			id: "toggle-feature-bar",
			name: "开关选中取词工具条",
			callback: () => this.toggleFeatureBar(),
		});
		this.addCommand({
			id: "open-manager",
			name: "打开词典管理",
			callback: () => void this.openView(DICT_MANAGER_VIEW),
		});
		this.addCommand({
			id: "open-review",
			name: "打开生词复习",
			callback: () => void this.openView(VOCAB_REVIEW_VIEW),
		});
		this.addCommand({
			id: "fav-toggle",
			name: "收藏/取消收藏（当前词）",
			callback: () => {
				const p = this.panel;
				if (p?.visible) {
					void p.favCurrent();
				} else {
					const sel = window.getSelection()?.toString().trim() ?? "";
					if (sel) void this.favWord(sel, sel);
				}
			},
		});

		this.addCommand({
			id: "pronounce-current",
			name: "发音（当前词）",
			hotkeys: [{ modifiers: ["Mod", "Shift"], key: "P" }],
			callback: () => {
				const p = this.panel;
				if (p?.visible) {
					void p.speakCurrent();
				} else {
					const sel = window.getSelection()?.toString().trim() ?? "";
					if (sel) void this.speakWord(sel);
				}
			},
		});

		this.registerView(DICT_MANAGER_VIEW, (leaf) =>
			makeDictManagerView(leaf, this),
		);
		this.registerView(VOCAB_REVIEW_VIEW, (leaf) =>
			makeVocabReviewView(leaf, this),
		);

		// Esc 关闭已迁移到 LookupPanel（capture 阶段，焦点在 CM6/iframe 也生效）
		this.addSettingTab(new LinguaNexSettingTab(this.app, this));

		// 选中功能条：等工作区布局稳定后再延迟 800ms 绑定选区监听，既零阻塞启动首帧，又无需干等 5s
		this.app.workspace.onLayoutReady(() => {
			this.fbarInitTimer = window.setTimeout(() => {
				this.fbarInitTimer = null;
				this.ensureFbar();
				this.applyFeatureBarState();
				this.registerDomEvent(document, "selectionchange", () => {
					this.ensureFbar().onSelectionChanged();
				});
			}, 800);
		});
		// 词典改为真正按需懒加载：启动阶段 0 磁盘读取、0 词典解压，首次查词/打开词典管理时毫秒级载入
	}

	onunload(): void {
		if (this.fbarInitTimer != null) {
			window.clearTimeout(this.fbarInitTimer);
			this.fbarInitTimer = null;
		}
		this.pdfHandler.unregister();
		this.panel?.dispose();
		this.fbar?.dispose();
		// 卸载时收起全部由插件弹出的提示，避免 Notice 残留在界面上
		this.toast.hideAll();
		for (const r of this.resourcesByDict.values()) r.dispose();
		this.resourcesByDict.clear();
		for (const m of this.loadedDicts) m.dispose();
		this.loadedDicts = [];
		this.dictsLoaded = false;
		this.dictLoadPromise = null;
	}

	/**
	 * 刷新已打开的 LinguaNex 视图：AI 开关、在线源启停等改动后立即重绘，
	 * 不再需要重启插件才生效。
	 */
	refreshOpenViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VOCAB_REVIEW_VIEW)) {
			const v = leaf.view as { reload?: () => void } | null;
			v?.reload?.();
		}
		for (const leaf of this.app.workspace.getLeavesOfType(DICT_MANAGER_VIEW)) {
			const v = leaf.view as { reload?: () => void } | null;
			v?.reload?.();
		}
	}

	/** 设置页「调试模式」开关入口：同步日志开关并懒创建面板挂/卸调试台 */
	setPanelDebug(on: boolean): void {
		setDebugLogging(on);
		this.ensurePanel().setDebugOverlay(on);
	}

	/**
	 * 保存笔记：笔记只对已收藏（已在生词本中）的单词持久保存。
	 * @param book 目标生词本，缺省用默认生词本
	 * @returns 是否写入成功；false 表示单词未收藏，调用方应提示用户先收藏
	 */
	async saveNote(word: string, note: string, book?: string): Promise<boolean> {
		const w = word.trim();
		if (!w) return false;
		const b = book || this.settings.vocab.defaultBook;
		// 收藏校验始终针对「当前要写入的生词本」，跨生词本不复用到默认本
		const list = await this.vocab.entries(b);
		const existed = list.some((e) => e.word.toLowerCase() === w.toLowerCase());
		if (!existed) return false;
		return await this.vocab.setNote(b, w, note);
	}

	/** 读取笔记：未收藏或尚无笔记时返回空串 */
	async loadNote(word: string, book?: string): Promise<string> {
		const w = word.trim();
		if (!w) return "";
		const e = await this.vocab.get(book || this.settings.vocab.defaultBook, w);
		return e?.note ?? "";
	}

	/** 查词方式切换（设置页调用）：hover 模式查词即悬浮面板完整复用抽屉，drawer 模式为贴顶抽屉 */
	setLookupMode(_mode: "drawer" | "hover"): void {
		// 面板已统一承载两种模式，无需额外启停
	}

	/** 查词面板当前是否可见（PDF 选区守卫等复用） */
	isPanelVisible(): boolean {
		return !!this.panel?.visible;
	}

	/** 取完整释义 HTML（悬浮窗复用抽屉同款渲染：完整资源解析 + 内联 CSS） */
	lookupDocHtml(word: string): string {
		for (const d of this.loadedDicts) {
			const r = d.lookup(word);
			if (r?.definition != null) {
				return this.ensurePanel().buildDoc(r.definition, d, this.resourcesByDict.get(d.dictPath));
			}
		}
		return "";
	}

	/** 取简洁纯文本释义（悬浮窗用）：首个命中的词典定义，去 HTML 后截断 */
	lookupDef(word: string, maxLen = 400): string {
		for (const d of this.loadedDicts) {
			const r = d.lookup(word);
			if (r?.definition != null) {
				return r.definition
					.replace(/<[^>]+>/g, " ")
					.replace(/sound:\/\/\S+/gi, "")
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, maxLen);
			}
		}
		return "";
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		// 兼容旧配置：Object.assign 对嵌套对象整体覆盖，补齐缺失的在线源配置项
		const online = this.settings.online as Partial<typeof DEFAULT_SETTINGS.online>;
		for (const key of Object.keys(DEFAULT_SETTINGS.online) as (keyof typeof DEFAULT_SETTINGS.online)[]) {
			if (!online[key]) {
				// online 段各 key 类型不同（translate 为 TranslateConfig），联合类型回填需断言
				(online as Record<string, unknown>)[key] = DEFAULT_SETTINGS.online[key];
			}
		}
		// 兼容旧配置：补齐 PDF 阅读查词配置
		if (!this.settings.pdf) {
			this.settings.pdf = { ...DEFAULT_SETTINGS.pdf };
		}
		// 兼容旧配置：补齐 AI 的自定义预设 / 模型列表 / 模型栏模式
		if (!this.settings.ai) {
			this.settings.ai = { ...DEFAULT_SETTINGS.ai };
		} else {
			if (!Array.isArray(this.settings.ai.customProviders)) {
				this.settings.ai.customProviders = [];
			}
			if (!Array.isArray(this.settings.ai.modelList)) {
				this.settings.ai.modelList = [];
			}
			if (this.settings.ai.modelMode !== "select") {
				this.settings.ai.modelMode = "input";
			}

		}
		// 兼容旧配置：补齐欧路同步配置
		if (!this.settings.eudic) {
			this.settings.eudic = { ...DEFAULT_SETTINGS.eudic };
		}
		// 兼容旧配置：补齐密钥持久化策略（缺省为落盘，保持既有行为）
		if (!this.settings.security || typeof this.settings.security.persistSecrets !== "boolean") {
			this.settings.security = { persistSecrets: true };
		}
		// 兼容旧配置：补齐发音控制配置
		if (!this.settings.audio) {
			this.settings.audio = { ...DEFAULT_SETTINGS.audio };
		} else {
			const audio = this.settings.audio as Partial<typeof DEFAULT_SETTINGS.audio>;
			for (const key of Object.keys(DEFAULT_SETTINGS.audio) as (keyof typeof DEFAULT_SETTINGS.audio)[]) {
				if (audio[key] === undefined) {
					(audio as Record<string, unknown>)[key] = DEFAULT_SETTINGS.audio[key];
				}
			}
		}
		// 兼容旧配置：补齐生词本复习算法参数
		if (!this.settings.vocab) {
			this.settings.vocab = { ...DEFAULT_SETTINGS.vocab };
		} else {
			const vocab = this.settings.vocab as Partial<typeof DEFAULT_SETTINGS.vocab>;
			if (!vocab.review) {
				vocab.review = { ...DEFAULT_SETTINGS.vocab.review };
			} else {
				const rev = vocab.review as Partial<typeof DEFAULT_SETTINGS.vocab.review>;
				for (const key of Object.keys(DEFAULT_SETTINGS.vocab.review) as (keyof typeof DEFAULT_SETTINGS.vocab.review)[]) {
					if ((rev as Record<string, unknown>)[key] === undefined) {
						(rev as Record<string, unknown>)[key] = DEFAULT_SETTINGS.vocab.review[key];
					}
				}
			}
		}
	}

	/**
	 * 落盘设置。开启「不持久化保存密钥」时，写盘副本里把 AI API Key 与欧路 Token 清空，
	 * 内存中的 settings 保持原值，本次会话照常可用。
	 * data.json 常被 Obsidian Sync / Git 同步，密钥不该跟着一起走。
	 */
	async saveSettings(): Promise<void> {
		if (this.settings.security?.persistSecrets === false) {
			await this.saveData({
				...this.settings,
				ai: { ...this.settings.ai, apiKey: "" },
				eudic: { ...this.settings.eudic, token: "" },
			});
			return;
		}
		await this.saveData(this.settings);
	}

	/** 扫描已添加的词典目录并合并到配置，随后重载 */
	async scanAndRefresh(): Promise<void> {
		const results: ScanResult[] = [];
		for (const dir of this.settings.dictDirs) {
			results.push(...(await scanDir(this.app.vault, dir)));
		}
		const merged: DictItem[] = [];
		for (const r of results) {
			if (!r.valid) continue;
			const existing = this.settings.dictionaries.find(
				(d) => d.path === r.mdxPath,
			);
			const groupName = dirName(r.mdxPath);
			merged.push(
				existing
					? { ...existing, group: existing.group || groupName }
					: {
							path: r.mdxPath,
							mddPath: r.mddPath,
							name: baseName(r.mdxPath),
							enabled: true,
							priority: 0,
							group: groupName,
					  },
			);
		}
		this.settings.dictionaries = merged;
		await this.saveSettings();
		await this.reloadDictionaries();
		this.toast.show(
			!merged.length
				? "LinguaNex：目录中未发现有效 .mdx 词典"
				: `LinguaNex：发现 ${merged.length} 个词典`,
			{ key: "lx-scan" },
		);
	}

	/** 按需懒加载入口：并发调用共享同一个加载 Promise；已加载则 0ms 直接返回 */
	async ensureDictionariesLoaded(): Promise<void> {
		if (this.dictsLoaded) return;
		if (this.dictLoadPromise) return this.dictLoadPromise;
		this.dictLoadPromise = this.reloadDictionaries().finally(() => {
			this.dictLoadPromise = null;
		});
		return this.dictLoadPromise;
	}

	/** 按配置加载/卸载词典与配套资源（并发载入 + 防重入） */
	async reloadDictionaries(): Promise<void> {
		if (this.reloading) return;
		this.reloading = true;
		try {
			for (const r of this.resourcesByDict.values()) r.dispose();
			this.resourcesByDict.clear();
			for (const m of this.loadedDicts) m.dispose();
			this.loadedDicts = [];

			const enabled = this.settings.dictionaries
				.filter((d) => d.enabled)
				.sort((a, b) => b.priority - a.priority);

			// 按目录缓存 scanDir 结果，避免同目录多本词典重复扫描
			const dirScanCache = new Map<string, Promise<ScanResult[]>>();
			const getDirScan = (dir: string): Promise<ScanResult[]> => {
				let p = dirScanCache.get(dir);
				if (!p) {
					p = scanDir(this.app.vault, dir);
					dirScanCache.set(dir, p);
				}
				return p;
			};

			const results = await Promise.all(
				enabled.map(async (d) => {
					try {
						const mdict = new LinguaNexMdict(d.path, d.mddPath, d.name);
						const dir = dirOf(d.path);
						const [, scans] = await Promise.all([
							mdict.load(this.app.vault),
							getDirScan(dir),
						]);
						const scan = scans.find((r) => r.mdxPath === d.path);
						const res = scan
							? await DictResources.load(this.app.vault, dir, scan.resourceFiles)
							: null;
						return { d, mdict, res };
					} catch (e: any) {
						this.toast.show(
							`LinguaNex 加载词典失败：${d.name}（${e?.message ?? "未知错误"}）。可尝试停用后重新启用，或重启 Obsidian`,
							{ key: `lx-dict-load-${d.path}`, duration: 5000 },
						);
						return null;
					}
				}),
			);

			for (const item of results) {
				if (!item) continue;
				this.loadedDicts.push(item.mdict);
				if (item.res) this.resourcesByDict.set(item.d.path, item.res);
			}
			this.dictsLoaded = true;
			this.refreshSources();
		} finally {
			this.reloading = false;
		}
	}

	/** 重建查词源列表（本地词典 + 在线词典 + AI）：支持词典懒加载前即刻展示全部 Tab */
	refreshSources(): void {
		const sources: LookupSource[] = [];
		const loadedByPath = new Map(this.loadedDicts.map((d) => [d.dictPath, d]));
		for (const item of this.settings.dictionaries) {
			if (!item.enabled) continue;
			const d = loadedByPath.get(item.path);
			sources.push({
				id: item.path,
				// 优先文件短名（header.title 可能超长，只在无短名时兜底）
				name: d?.displayName || item.name || baseName(item.path) || d?.info.header?.title || "词典",
				mdict: d,
				resources: d ? this.resourcesByDict.get(d.dictPath) : undefined,
				priority: item.priority ?? 0,
			});
		}
		// 在线词典并入同一列表：与本地词典一起按 priority 降序（默认 0 = 末位，可 ↑ 上移）
		for (const s of this.enabledOnlineSources()) {
			sources.push({
				id: s.id,
				name: s.name,
				isOnline: true,
				priority: s.cfg.priority ?? 0,
			});
		}
		// 统一按显示优先级降序排列（本地与在线同列表排序）；AI 恒为最后
		sources.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
		if (this.settings.ai.enabled) {
			sources.push({ id: "__ai__", name: "AI 释义", isAI: true });
		}
		if (this.panel) this.panel.setSources(sources);
	}

	/** 当前启用的在线词典源（按优先级降序，供列表与发音兜底共用） */
	enabledOnlineSources(): { id: string; name: string; cfg: OnlineSourceConfig }[] {
		const out: { id: string; name: string; cfg: OnlineSourceConfig }[] = [];
		const yo = this.settings.online?.youdao;
		if (yo?.enabled) out.push({ id: YOUDao_SOURCE_ID, name: "有道", cfg: yo });
		const fd = this.settings.online?.freeDict;
		if (fd?.enabled) out.push({ id: FREE_DICT_SOURCE_ID, name: "Free Dictionary", cfg: fd });
		const tr = this.settings.online?.translate;
		if (tr?.enabled) out.push({ id: TRANSLATE_SOURCE_ID, name: "在线翻译", cfg: tr });
		return out.sort((a, b) => (b.cfg.priority ?? 0) - (a.cfg.priority ?? 0));
	}

	/** 按在线源 ID 查词并渲染面板 HTML；sourceId 缺省时走有道 */
	async queryOnline(
		sourceId: string | undefined,
		word: string,
	): Promise<{
		doc: string;
		sourceName: string;
		audioBr: string | null;
		audioUs: string | null;
	} | null> {
		const id = sourceId ?? YOUDao_SOURCE_ID;
		if (id === YOUDao_SOURCE_ID) {
			const e = await this.youdao.query(word);
			const ce = /[\u4e00-\u9fff]/.test(word);
			const label = ce ? "有道词典（汉英）" : "有道词典（在线）";
			return e
				? {
						doc: buildOnlineDoc(e, label),
						sourceName: label,
						audioBr: e.audioBr,
						audioUs: e.audioUs,
					}
				: null;
		}
		if (id === FREE_DICT_SOURCE_ID) {
			const e = await this.freeDict.query(word);
			return e
				? {
						doc: buildOnlineDoc(e, "Free Dictionary"),
						sourceName: "Free Dictionary",
						audioBr: e.audioBr,
						audioUs: e.audioUs,
					}
				: null;
		}
		if (id === TRANSLATE_SOURCE_ID) {
			const tr = this.settings.online?.translate;
			const r = tr ? await translateSentence(tr, word) : null;
			return r
				? {
						doc: buildTranslateDoc(word, r.text, r.sourceName),
						sourceName: r.sourceName,
						audioBr: null,
						audioUs: null,
					}
				: null;
		}
		return null;
	}

	/** 打开查词面板（可带词）；带词时默认走词典源，避免默认消耗 AI Token */
	openLookup(word?: string): void {
		const p = this.ensurePanel();
		p.show();
		if (word) void p.lookup(word, true, true);
	}

	/** 按当前查词模式路由：hover 模式弹悬浮释义窗，drawer 模式打开抽屉面板 */
	lookupFromSelection(word: string, rect: DOMRect): void {
		if (this.settings.lookup.mode === "hover") {
			void this.ensurePanel().showAt(word, rect);
			return;
		}
		this.openLookup(word);
	}

	/** 打开面板并直接用 AI 解释（选中工具条的 AI 入口） */
	aiLookupWord(word: string): void {
		void this.ensurePanel().lookupAI(word);
	}

	/** AI 翻译（PDF 右键菜单入口）：整句翻译成中文 */
	aiTranslateText(text: string): void {
		void this.ensurePanel().lookupAIPrompt(
			text,
			"请将以下内容翻译成通顺自然的中文，只输出译文，不要解释：\n\n" + text,
		);
	}

	/** AI 详解（PDF 右键菜单入口）：整句/单词深度讲解 */
	aiExplainText(text: string): void {
		void this.ensurePanel().lookupAIPrompt(
			text,
			"请详细讲解以下内容：若是单词则给出词源、记忆技巧、词根词缀、用法例句；若是句子则逐句解释结构与含义。使用 Markdown 输出：\n\n" +
				text,
		);
	}

	/** 发音：mdd 音频（可关）→ 有道兜底（英/美可选）→ Free Dictionary 兜底（英/美可选）→ TTS */
	async speakWord(word: string): Promise<void> {
		const audio = this.settings.audio;
		// 1) 本地 mdd 音频（懒加载词典后再查）
		if (audio.localEnabled && this.settings.dictionaries.some((d) => d.enabled)) {
			await this.ensureDictionariesLoaded();
			for (const d of this.loadedDicts) {
				const r = d.lookup(word);
				if (r?.definition != null) {
					const sp = extractSoundPath(r.definition);
					if (sp && (await playMddAudio(d, sp))) return;
				}
			}
		}
		// 2) 有道在线兜底
		if (audio.youdaoEnabled && this.settings.online?.youdao?.enabled) {
			const entry = await this.youdao.query(word);
			if (entry) {
				const url =
					audio.youdaoVariant === 2
						? entry.audioUs || entry.audioBr
						: entry.audioBr || entry.audioUs;
				if (url && (await playAudioUrl(url))) return;
			}
		}
		// 3) Free Dictionary 轻量源兜底
		if (audio.freeEnabled && this.settings.online?.freeDict?.enabled) {
			const entry = await this.freeDict.query(word);
			if (entry) {
				const url =
					audio.freeVariant === "us"
						? entry.audioUs || entry.audioBr
						: entry.audioBr || entry.audioUs;
				if (url && (await playAudioUrl(url))) return;
			}
		}
		if (this.settings.tts.enabled) speakTTS(word, this.settings.tts.rate);
	}

	/** 收藏/取消收藏切换：未收藏则加入默认生词本，已收藏则从默认生词本移除 */
	async favWord(word: string, context?: string): Promise<void> {
		const faved = await this.isFavorited(word);
		if (faved) {
			await this.removeFromDefaultBook(word);
			this.toast.show(`已取消收藏：${word}`, { key: "lx-fav", duration: 2200 });
			return;
		}
		await this.addToDefaultBook(word, "", false, context);
		// auto 模式：收藏生词后自动同步到欧路（静默，失败不打断收藏）
		if (this.settings.eudic.enabled && this.settings.eudic.syncMode === "auto") {
			try {
				await this.eudicService.syncLocalToEudic([word]);
			} catch (error) {
				console.error("[LinguaNex] Auto eudic sync failed:", error);
			}
		}
	}

	/** 从默认生词本移除单词（取消收藏） */
	async removeFromDefaultBook(word: string): Promise<void> {
		const book = this.settings.vocab.defaultBook;
		if (!book || !word) return;
		await this.vocab.remove(book, word);
	}

	/** 取本地全部生词本单词（默认生词本优先，其余合并） */
	async allLocalWords(): Promise<string[]> {
		const books = await this.vocab.books();
		const words: string[] = [];
		for (const b of books) {
			const entries = await this.vocab.entries(b);
			for (const e of entries) {
				if (!words.includes(e.word)) words.push(e.word);
			}
		}
		return words;
	}

	/** 本地 → 欧路 手动同步（设置页调用），返回统计 */
	async syncLocalToEudicManual(): Promise<{ added: number; failed: number; skipped: number }> {
		const localWords = await this.allLocalWords();
		const res = await this.eudicService.syncLocalToEudic(localWords);
		return { added: res.added, failed: res.failed, skipped: res.skipped };
	}

	/** 欧路 → 本地 手动同步（设置页调用）：批量合并入默认生词本（仅落盘一次），返回统计 */
	async syncEudicToLocalManual(): Promise<{ imported: number; skipped: number }> {
		const res = await this.eudicService.syncEudicToLocal();
		const book = this.settings.vocab.defaultBook;
		const books = await this.vocab.books();
		if (!books.includes(book)) await this.vocab.createBook(book);
		const now = Date.now();
		const batch = res.words.map((w) => ({
			word: w,
			dictId: "__eudic__",
			definition: undefined,
			addedAt: now,
			reviewCount: 0,
		}));
		const { added, skipped } = await this.vocab.addBatch(book, batch);
		return { imported: added, skipped };
	}

	/** 判断单词是否已收藏到默认生词本（供收藏星标激活态显示） */
	async isFavorited(word: string): Promise<boolean> {
		const book = this.settings.vocab.defaultBook;
		if (!book || !word) return false;
		const list = await this.vocab.entries(book);
		return list.some((e) => e.word.toLowerCase() === word.toLowerCase());
	}

	async addToDefaultBook(
		word: string,
		definition?: string,
		silent = false,
		context?: string,
	): Promise<void> {
		const book = this.settings.vocab.defaultBook;
		const books = await this.vocab.books();
		if (!books.includes(book)) await this.vocab.createBook(book);
		// definition 不再写入词典原文 HTML —— 生词本只存单词 + 复习状态，复习时按词重新查词典
		const ctx = context
			? context.replace(/\s+/g, " ").trim().slice(0, 80)
			: undefined;
		await this.vocab.add(book, {
			word,
			dictId: "__manual__",
			addedAt: Date.now(),
			reviewCount: 0,
			context: ctx,
		});
		// 收藏反馈统一走 toast：带明确时长，不会像 new Notice 那样长期挂住
		if (!silent) {
			this.toast.show(`已收藏到「${book}」：${word}`, { key: "lx-fav", duration: 2200 });
		}
	}

	private async openView(type: string): Promise<void> {
		const leaf = this.app.workspace.getLeaf(false);
		await leaf.setViewState({ type, active: true });
	}

	/** 打开生词复习页；book 指定时直接定位到该生词本 */
	async openReview(book?: string): Promise<void> {
		if (book) {
			const books = await this.vocab.books();
			if (books.includes(book)) {
				this.pendingReviewBook = book;
			}
		}
		await this.openView(VOCAB_REVIEW_VIEW);
	}
}

function baseName(p: string): string {
	const seg = p.split("/").filter(Boolean);
	return seg.length ? (seg[seg.length - 1] as string) : p;
}

function dirOf(p: string): string {
	const idx = p.lastIndexOf("/");
	return idx >= 0 ? p.slice(0, idx) : ".";
}

function dirName(p: string): string {
	const d = dirOf(p);
	const idx = d.lastIndexOf("/");
	const seg = idx >= 0 ? d.slice(idx + 1) : d;
	return seg || "未分组";
}
