import { Vault } from "obsidian";

export interface DailyStats {
	date: string;
	count: number;       // 同词同日最多 3 次后的实际计入次数
	forgot: number;
	fuzzy: number;
	known: number;
	proficiencySum: number;
	proficiencyCount: number;
	uniqueWords: Set<string>;
	wordCountMap: Map<string, number>;
	words: string[];     // 当日去重词条（首次出现顺序）
}

/** 单次复习记录：[日期 YYYY-MM-DD, 评级 0忘记/1模糊/2认识, 当次熟练度] */
export type ReviewPoint = [string, 0 | 1 | 2, number];

/** 生词本存放目录（相对库根，不含库名，任何库名通用）：<vault>/linguanex/vocab */
export const VOCAB_ROOT = "linguanex";

export interface VocabEntry {
	word: string;
	dictId: string;
	definition?: string;
	/** 用户笔记：查词/复习时随手记录的想法。仅对已收藏（即在生词本中）的单词持久保存 */
	note?: string;
	addedAt: number;
	reviewCount: number;
	lastReviewAt?: number;
	context?: string;
	proficiency?: number;
	consecutiveCorrect?: number;
	interval?: number;
	easeFactor?: number;
	lastReviewed?: number;
	nextReview?: number;
	/** 逐次复习记录，热力图数据源；随词条一起存储，不再单独维护日志文件 */
	hist?: ReviewPoint[];
}

export interface ReviewConfig {
	intervalNew: number;
	intervalFamiliar: number;
	intervalKnown: number;
	easeStep: number;
	easePenalty: number;
	hardStreak: number;
	goodStreak: number;
	planDays: number;
}

export const DEFAULT_REVIEW: ReviewConfig = {
	intervalNew: 1,
	intervalFamiliar: 3,
	intervalKnown: 7,
	easeStep: 0.1,
	easePenalty: 0.2,
	hardStreak: 2,
	goodStreak: 3,
	planDays: 30,
};

/** 同一天最多保留 3 条（热力图本就按 3 条封顶，多余记录无意义，也避免历史无限膨胀） */
function capHist(hist: ReviewPoint[]): ReviewPoint[] {
	const perDay = new Map<string, number>();
	const kept: ReviewPoint[] = [];
	for (const pt of hist) {
		const n = (perDay.get(pt[0]) ?? 0) + 1;
		perDay.set(pt[0], n);
		if (n <= 3) kept.push(pt);
	}
	return kept;
}

function appendPoint(hist: ReviewPoint[] | undefined, point: ReviewPoint): ReviewPoint[] {
	return capHist([...(hist ?? []), point]);
}

const DAY_KEY = new Intl.DateTimeFormat("en-CA", {
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
});

export function applyRating(e: VocabEntry, rating: 0 | 1 | 2, cfg?: Partial<ReviewConfig>): VocabEntry {
	const c: ReviewConfig = { ...DEFAULT_REVIEW, ...(cfg ?? {}) };
	const now = Date.now();
	const next: VocabEntry = {
		...e,
		reviewCount: (e.reviewCount ?? 0) + 1,
		lastReviewed: now,
		lastReviewAt: now,
	};
	next.proficiency = e.proficiency ?? 0;
	next.consecutiveCorrect = e.consecutiveCorrect ?? 0;
	next.easeFactor = e.easeFactor ?? 2.5;

	if (rating === 0) {
		next.proficiency = 0;
		next.consecutiveCorrect = 0;
		next.easeFactor = Math.max(1.3, next.easeFactor - c.easePenalty);
	} else if (rating === 1) {
		next.consecutiveCorrect += 1;
		if (next.consecutiveCorrect >= c.hardStreak) {
			next.proficiency = Math.max(next.proficiency, 1);
			next.consecutiveCorrect = 0;
			next.easeFactor = Math.min(3, next.easeFactor + c.easeStep);
		} else {
			next.easeFactor = Math.min(3, next.easeFactor + c.easeStep / 2);
		}
	} else {
		next.consecutiveCorrect += 1;
		if (next.proficiency === 0 && next.consecutiveCorrect >= c.hardStreak) {
			next.proficiency = 2;
			next.consecutiveCorrect = 0;
			next.easeFactor = Math.min(3, next.easeFactor + c.easeStep * 2);
		} else if (next.proficiency === 1 && next.consecutiveCorrect >= c.goodStreak) {
			next.proficiency = 2;
			next.consecutiveCorrect = 0;
			next.easeFactor = Math.min(3, next.easeFactor + c.easeStep * 1.5);
		} else {
			next.easeFactor = Math.min(3, next.easeFactor + c.easeStep);
		}
	}
	next.interval =
		next.proficiency === 0
			? c.intervalNew
			: next.proficiency === 1
				? c.intervalFamiliar
				: c.intervalKnown;
	next.nextReview = now + next.interval * 24 * 60 * 60 * 1000;
	// 复习记录直接挂在词条上：日期、评级、当次熟练度
	next.hist = appendPoint(e.hist, [
		DAY_KEY.format(new Date(now)),
		rating,
		Math.round(next.proficiency),
	]);
	return next;
}

export function sortByDue(entries: VocabEntry[], now = Date.now()): VocabEntry[] {
	return [...entries].sort((a, b) => {
		const aDue = a.nextReview === undefined || a.nextReview <= now;
		const bDue = b.nextReview === undefined || b.nextReview <= now;
		if (aDue !== bDue) return aDue ? -1 : 1;
		return (a.nextReview ?? a.addedAt) - (b.nextReview ?? b.addedAt);
	});
}

export interface ScheduleGroup {
	dayOffset: number;
	label: string;
	count: number;
	entries: VocabEntry[];
}

export class VocabStore {
	private cache = new Map<string, VocabEntry[]>();

	constructor(
		private vault: Vault,
		private baseDir: string,
		/** 旧版插件目录；仅用于首次搬迁，之后不再读写 */
		private legacyDir = "",
	) {}

	/** 外部同步（如 Obsidian Sync / Git）改动生词本文件时清除内存缓存 */
	invalidate(book?: string): void {
		if (book) this.cache.delete(book);
		else this.cache.clear();
	}

	private bookPath(book: string): string {
		const safe = book.replace(/[\\/:*?"<>|]/g, "_");
		return `${this.baseDir}/vocab/${safe}.json`;
	}

	private async ensureDir(dir: string): Promise<void> {
		let cur = "";
		for (const seg of dir.split("/").filter(Boolean)) {
			cur = cur ? `${cur}/${seg}` : seg;
			if (!(await this.vault.adapter.exists(cur))) {
				await this.vault.adapter.mkdir(cur);
			}
		}
	}

	private adopted = false;

	async ensureBase(): Promise<void> {
		const dir = `${this.baseDir}/vocab`;
		await this.ensureDir(dir);
		if (this.adopted || !this.legacyDir) return;
		this.adopted = true;
		// 目标目录还是空的，且旧插件目录里有生词本：复制过来，避免升级后数据“消失”
		const existing = await this.vault.adapter.list(dir);
		if (existing.files.some((f) => f.toLowerCase().endsWith(".json"))) return;
		const legacy = `${this.legacyDir}/vocab`;
		if (!(await this.vault.adapter.exists(legacy))) return;
		for (const f of (await this.vault.adapter.list(legacy)).files) {
			if (!f.toLowerCase().endsWith(".json")) continue;
			const name = f.split("/").pop();
			if (!name) continue;
			await this.vault.adapter.write(`${dir}/${name}`, await this.vault.adapter.read(f));
		}
	}

	async books(): Promise<string[]> {
		const dir = `${this.baseDir}/vocab`;
		let listed: { files: string[] };
		try {
			listed = await this.vault.adapter.list(dir);
		} catch {
			// 目录尚未创建时直接返回空列表，不在这里建目录
			return [];
		}
		return listed.files
			.filter((f) => f.toLowerCase().endsWith(".json"))
			.map((f) => {
				const seg = f.split("/").filter(Boolean);
				return (seg[seg.length - 1] ?? "").replace(/\.json$/i, "");
			})
			.filter((name) => name !== "");
	}

	async createBook(name: string): Promise<boolean> {
		await this.ensureBase();
		const p = this.bookPath(name);
		if (await this.vault.adapter.exists(p)) return false;
		await this.vault.adapter.write(p, "[]");
		return true;
	}

	async deleteBook(name: string): Promise<void> {
		this.cache.delete(name);
		const p = this.bookPath(name);
		if (await this.vault.adapter.exists(p)) {
			await this.vault.adapter.remove(p);
		}
	}

	async renameBook(oldName: string, newName: string): Promise<boolean> {
		const entries = await this.entries(oldName);
		await this.deleteBook(oldName);
		await this.createBook(newName);
		if (entries.length) {
			await this.save(newName, entries);
		} else {
			this.cache.set(newName, []);
		}
		return true;
	}

	async entries(book: string): Promise<VocabEntry[]> {
		const cached = this.cache.get(book);
		if (cached) return cached;
		const p = this.bookPath(book);
		try {
			if (!(await this.vault.adapter.exists(p))) {
				this.cache.set(book, []);
				return [];
			}
			const raw = await this.vault.adapter.read(p);
			const parsed = JSON.parse(raw || "[]");
			const list: VocabEntry[] = Array.isArray(parsed) ? parsed : [];
			this.cache.set(book, list);
			return list;
		} catch {
			return [];
		}
	}

	async add(book: string, entry: VocabEntry): Promise<void> {
		// 添加生词时才确保目录存在（插件启用时未建目录的场景在此补齐）
		await this.ensureBase();
		const list = [...(await this.entries(book))];
		const idx = list.findIndex((e) => e.word.toLowerCase() === entry.word.toLowerCase());
		if (idx >= 0) {
			list[idx] = { ...entry };
		} else {
			list.push(entry);
		}
		await this.save(book, list);
	}

	/** 批量添加生词（只落盘一次，避免循环写 N 次磁盘） */
	async addBatch(book: string, entriesToAdd: VocabEntry[]): Promise<{ added: number; skipped: number }> {
		if (!entriesToAdd.length) return { added: 0, skipped: 0 };
		await this.ensureBase();
		const list = [...(await this.entries(book))];
		const existing = new Set(list.map((e) => e.word.toLowerCase()));
		let added = 0;
		let skipped = 0;
		for (const entry of entriesToAdd) {
			const k = entry.word.toLowerCase();
			if (existing.has(k)) {
				skipped++;
				continue;
			}
			existing.add(k);
			list.push(entry);
			added++;
		}
		if (added > 0) await this.save(book, list);
		return { added, skipped };
	}

	async remove(book: string, word: string): Promise<void> {
		const list = await this.entries(book);
		const next = list.filter((e) => e.word.toLowerCase() !== word.toLowerCase());
		await this.save(book, next);
	}

	async update(book: string, word: string, patch: Partial<VocabEntry>): Promise<void> {
		const list = [...(await this.entries(book))];
		const idx = list.findIndex((e) => e.word.toLowerCase() === word.toLowerCase());
		if (idx < 0) return;
		list[idx] = { ...list[idx], ...patch };
		await this.save(book, list);
	}

	/** 取单个词条（未找到返回 null；供笔记读取等场景使用） */
	async get(book: string, word: string): Promise<VocabEntry | null> {
		const list = await this.entries(book);
		return list.find((e) => e.word.toLowerCase() === word.toLowerCase()) ?? null;
	}

	/**
	 * 写入笔记。仅更新 note 字段，不动复习数据。
	 * 调用方需先确保该单词已收藏（生词本中存在该词条）。
	 */
	async setNote(book: string, word: string, note: string): Promise<boolean> {
		const list = [...(await this.entries(book))];
		const idx = list.findIndex((e) => e.word.toLowerCase() === word.toLowerCase());
		if (idx < 0) return false;
		list[idx] = { ...list[idx], note };
		await this.save(book, list);
		return true;
	}

	async dueEntries(book: string, now = Date.now()): Promise<VocabEntry[]> {
		const list = await this.entries(book);
		return list.filter((e) => e.nextReview === undefined || e.nextReview <= now);
	}

	async schedule(book: string, horizonDays = 30, now = Date.now()): Promise<ScheduleGroup[]> {
		const list = await this.entries(book);
		const DAY = 24 * 60 * 60 * 1000;
		const groups = new Map<number, ScheduleGroup>();
		const ensure = (offset: number, label: string): ScheduleGroup => {
			let g = groups.get(offset);
			if (!g) {
				g = { dayOffset: offset, label, count: 0, entries: [] };
				groups.set(offset, g);
			}
			return g;
		};
		for (const e of list) {
			if (e.nextReview === undefined) {
				const g = ensure(-1, "未安排 · 随时可复习");
				g.entries.push(e);
				g.count += 1;
			} else {
				const diff = e.nextReview - now;
				if (diff <= 0) {
					const g = ensure(0, "今天已到期");
					g.entries.push(e);
					g.count += 1;
				} else {
					const offset = Math.ceil(diff / DAY);
					if (offset > horizonDays) continue;
					const date = new Date(e.nextReview).toLocaleDateString();
					const g = ensure(offset, `${offset === 1 ? "明天" : `${offset} 天后`} · ${date}`);
					g.entries.push(e);
					g.count += 1;
				}
			}
		}
		const sorted = [...groups.values()].sort((a, b) => a.dayOffset - b.dayOffset);
		for (const g of sorted) {
			g.entries.sort((a, b) => (a.nextReview ?? a.addedAt) - (b.nextReview ?? b.addedAt));
		}
		return sorted;
	}

	// ===== 热力图数据源：词条 hist =====

	/** 聚合某本生词本某月的复习统计；同词同日多次最多计 3 次 */
	async getDailyStats(book: string, year: number, month: number): Promise<Map<string, DailyStats>> {
		const list = await this.entries(book);
		const daily = new Map<string, DailyStats>();
		const prefix = `${year}-${String(month + 1).padStart(2, "0")}-`;
		const MAX = 3;
		for (const e of list) {
			for (const [day, rating, prof] of e.hist ?? []) {
				if (!day.startsWith(prefix)) continue;
				let st = daily.get(day);
				if (!st) {
					st = {
						date: day,
						count: 0,
						forgot: 0,
						fuzzy: 0,
						known: 0,
						proficiencySum: 0,
						proficiencyCount: 0,
						uniqueWords: new Set(),
						wordCountMap: new Map(),
						words: [],
					};
					daily.set(day, st);
				}
				const prev = st.wordCountMap.get(e.word) ?? 0;
				if (prev >= MAX) continue;
				st.wordCountMap.set(e.word, prev + 1);
				st.count += 1;
				st.uniqueWords.add(e.word);
				if (prev === 0) st.words.push(e.word);
				if (rating === 0) st.forgot += 1;
				else if (rating === 1) st.fuzzy += 1;
				else st.known += 1;
				st.proficiencySum += prof;
				st.proficiencyCount += 1;
			}
		}
		return daily;
	}

	private async save(book: string, list: VocabEntry[]): Promise<void> {
		await this.ensureBase();
		this.cache.set(book, list);
		await this.vault.adapter.write(this.bookPath(book), JSON.stringify(list, null, 2));
	}
}
