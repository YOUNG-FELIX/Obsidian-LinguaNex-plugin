import { Platform, Vault } from "obsidian";

// vendor mdict-js（已深度优化：按需二分查找 + KeyBlock/RecordBlock LRU 缓存 + 零拷贝 + 桌面端持久 fd）
// @ts-ignore
import mdictCjs from "../vendor/mdict/mdict.js";
// @ts-ignore
const Mdict: any = (mdictCjs as any).default ?? mdictCjs;

export interface LookupResult {
	keyText: string;
	definition: string | null;
}

export interface DictInfo {
	wordCount: number;
	initMs: number;
	hasMdd: boolean;
	header: any;
}

/** 移动端 mdd 超过该大小不整读（音频降级为在线/TTS）；桌面端直接走磁盘按需读取，不受此限制 */
const MOBILE_MDD_MAX_BYTES = 80 * 1024 * 1024;
/** @@@LINK= 最大重定向跳数（防环） */
const MAX_LINK_HOPS = 5;

/** 桌面端尝试将库内相对路径解析为本地文件系统绝对路径（支持按需磁盘读取，无需把几十 MB 读进内存） */
function resolveDesktopFullPath(vault: Vault, relOrAbsPath: string): string | null {
	if (Platform.isMobile) return null;
	try {
		const adapter = vault.adapter as unknown as { getFullPath?: (p: string) => string };
		const full =
			relOrAbsPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(relOrAbsPath)
				? relOrAbsPath
				: typeof adapter.getFullPath === "function"
					? adapter.getFullPath(relOrAbsPath)
					: null;
		if (!full) return null;
		// 校验文件可读后再走 fs 路径，否则退回 vault.adapter.readBinary
		// eslint-disable-next-line @typescript-eslint/no-var-requires -- desktop-only fs access to check dictionary file readability, guarded by caller
		const fs = require("fs");
		if (fs.existsSync(full)) return full;
		return null;
	} catch {
		return null;
	}
}

/**
 * LinguaNexMdict — 单个词典（mdx + 同名 mdd）的高性能封装。
 * - 桌面端：直接走磁盘 fd 按需读取索引与块（打开 50MB+ 大词典仅需 ~2ms、~1MB 内存）。
 * - 移动端：通过 adapter.readBinary 读入后零拷贝按需二分查块（不再启动期解压 10 万词头，避免卡死与 OOM）。
 * - 自动跟随 @@@LINK= 重定向（如 better → good），内置 Blob URL 缓存并在 dispose 时统一释放。
 */
export class LinguaNexMdict {
	private handle: any = null;
	private mddHandle: any = null;
	private loaded = false;
	private blobUrlCache = new Map<string, string>();
	public info: DictInfo = {
		wordCount: 0,
		initMs: 0,
		hasMdd: false,
		header: null,
	};

	constructor(
		public dictPath: string,
		public mddPath: string | null = null,
		public displayName: string = "",
	) {}

	/** 释放句柄、文件描述符与所有已创建的 Blob URL */
	dispose(): void {
		for (const url of this.blobUrlCache.values()) {
			try {
				URL.revokeObjectURL(url);
			} catch {
				/* ignore */
			}
		}
		this.blobUrlCache.clear();
		try {
			this.handle?.close?.();
		} catch {
			/* ignore */
		}
		try {
			this.mddHandle?.close?.();
		} catch {
			/* ignore */
		}
		this.handle = null;
		this.mddHandle = null;
		this.loaded = false;
		this.info = { wordCount: 0, initMs: 0, hasMdd: false, header: null };
	}

	async load(vault: Vault): Promise<void> {
		this.dispose();
		const t0 = performance.now();
		const desktopMdx = resolveDesktopFullPath(vault, this.dictPath);

		if (desktopMdx) {
			this.handle = new Mdict(desktopMdx);
			if (this.mddPath) {
				try {
					const desktopMdd = resolveDesktopFullPath(vault, this.mddPath);
					if (desktopMdd) {
						this.mddHandle = new Mdict(desktopMdd);
					}
				} catch {
					this.mddHandle = null;
				}
			}
		} else {
			const ab = await vault.adapter.readBinary(this.dictPath);
			this.handle = new Mdict(this.dictPath, { source: "buffer", fileBuffer: ab });
			if (this.mddPath) {
				try {
					const stat = await vault.adapter.stat(this.mddPath);
					if (stat && stat.size <= MOBILE_MDD_MAX_BYTES) {
						const mddAb = await vault.adapter.readBinary(this.mddPath);
						this.mddHandle = new Mdict(this.mddPath, { source: "buffer", fileBuffer: mddAb });
					}
				} catch {
					this.mddHandle = null;
				}
			}
		}

		this.info.initMs = Math.round(performance.now() - t0);
		this.info.wordCount =
			typeof this.handle?.wordCount === "function"
				? this.handle.wordCount()
				: this.handle?.keyHeader?.entriesNum ?? 0;
		this.info.header = this.handle?.header ?? null;
		this.info.hasMdd = !!this.mddHandle;
		this.loaded = true;
	}

	get isLoaded(): boolean {
		return this.loaded;
	}

	/** 精确 + 词形还原 + @@@LINK= 自动重定向查找 */
	lookup(raw: string): LookupResult {
		if (!this.handle) return { keyText: raw, definition: null };
		const trimmed = raw.trim();
		if (!trimmed) return { keyText: raw, definition: null };
		for (const w of this.variants(trimmed)) {
			const resolved = this.lookupWithRedirect(w);
			if (resolved && resolved.definition != null) return resolved;
		}
		return { keyText: raw, definition: null };
	}

	private lookupWithRedirect(word: string): LookupResult | null {
		let cur = word;
		const visited = new Set<string>();
		for (let hop = 0; hop <= MAX_LINK_HOPS; hop++) {
			const keyNorm = cur.toLowerCase();
			if (visited.has(keyNorm)) return null;
			visited.add(keyNorm);

			let r: LookupResult | null = null;
			try {
				r = this.handle.lookup(cur);
			} catch {
				return null;
			}
			if (!r || r.definition == null) return null;
			const cleanDef = r.definition.replace(/\0+$/, "");
			const linkMatch = cleanDef.match(/^\s*@@@LINK=(.+?)\s*$/i);
			if (!linkMatch) {
				return { keyText: r.keyText, definition: cleanDef };
			}
			const target = linkMatch[1].trim();
			if (!target) return { keyText: r.keyText, definition: cleanDef };
			cur = target;
		}
		return null;
	}

	keys(): string[] {
		return this.handle ? this.handle.keys() : [];
	}

	/** 从 mdd 提取资源（图片/音频/css），返回真实原始二进制字节（修复旧版把 base64 误当 UTF-8 编码导致损坏的问题） */
	resource(key: string): Uint8Array | null {
		if (!this.mddHandle) return null;
		const norm = key.replace(/\//g, "\\");
		const candidates = [
			norm.startsWith("\\") ? norm : "\\" + norm,
			norm.replace(/^\\+/, ""),
			key,
		];
		const seen = new Set<string>();
		for (const c of candidates) {
			if (seen.has(c)) continue;
			seen.add(c);
			try {
				if (typeof this.mddHandle.lookupRaw === "function") {
					const r = this.mddHandle.lookupRaw(c);
					if (r?.data instanceof Uint8Array && r.data.byteLength > 0) return r.data;
				} else {
					const r = this.mddHandle.lookup(c);
					if (!r || r.definition == null) continue;
					if (r.definition instanceof Uint8Array) return r.definition;
					if (typeof r.definition === "string") {
						const bin = atob(r.definition);
						const out = new Uint8Array(bin.length);
						for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
						return out;
					}
				}
			} catch {
				/* try next candidate */
			}
		}
		return null;
	}

	/** 提取 mdd 资源并缓存 Blob URL（同词典复用，dispose 时统一 revoke，彻底杜绝 Blob 内存泄漏） */
	resourceAsBlobUrl(key: string, mime = "application/octet-stream"): string | null {
		const cacheKey = `${mime}|${key}`;
		const hit = this.blobUrlCache.get(cacheKey);
		if (hit) return hit;
		const data = this.resource(key);
		if (!data) return null;
		try {
			const blob = new Blob([data as unknown as BlobPart], { type: mime });
			const url = URL.createObjectURL(blob);
			this.blobUrlCache.set(cacheKey, url);
			return url;
		} catch {
			return null;
		}
	}

	private variants(w: string): string[] {
		const out: string[] = [];
		const seen = new Set<string>();
		const push = (s: string) => {
			if (s && !seen.has(s)) {
				seen.add(s);
				out.push(s);
			}
		};
		push(w);
		const lw = w.toLowerCase();
		if (lw !== w) push(lw);
		const lx = w[0] ? w[0].toUpperCase() + w.slice(1) : w;
		if (lx !== w && lx !== lw) push(lx);

		// 常见英文屈折变化还原（按精确度排序）
		if (lw.endsWith("ies") && lw.length > 3) push(lw.slice(0, -3) + "y");
		if (lw.endsWith("ied") && lw.length > 3) push(lw.slice(0, -3) + "y");
		if (lw.endsWith("ier") && lw.length > 4) push(lw.slice(0, -3) + "y");
		if (lw.endsWith("iest") && lw.length > 5) push(lw.slice(0, -4) + "y");
		if (lw.endsWith("ing") && lw.length > 4) {
			const stem = lw.slice(0, -3);
			push(stem);
			push(stem + "e");
			if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
				push(stem.slice(0, -1));
			}
		}
		if (lw.endsWith("ed") && lw.length > 3) {
			const stem = lw.slice(0, -2);
			push(stem);
			push(lw.slice(0, -1));
			if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
				push(stem.slice(0, -1));
			}
		}
		if (lw.endsWith("es") && lw.length > 3) push(lw.slice(0, -2));
		if (lw.endsWith("s") && lw.length > 2) push(lw.slice(0, -1));
		if (lw.endsWith("er") && lw.length > 4) push(lw.slice(0, -2));
		if (lw.endsWith("est") && lw.length > 5) push(lw.slice(0, -3));
		return out;
	}
}
