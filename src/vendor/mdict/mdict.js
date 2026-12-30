"use strict";

var _interopRequireDefault = require("@babel/runtime/helpers/interopRequireDefault");

Object.defineProperty(exports, "__esModule", {
  value: true
});
exports["default"] = void 0;

var _mdictBase = _interopRequireDefault(require("./mdict-base"));
var _common = _interopRequireDefault(require("./common"));

/**
 * High-performance On-Demand Mdict reader.
 * - O(1) startup: parses only header, keyBlockInfo (~2KB), and recordBlockInfo (~60KB).
 * - O(log B + log K) lookup: binary-searches keyBlockInfoList -> decodes only 1 keyBlock (LRU cached)
 *   -> decodes only 1 recordBlock (LRU cached).
 * - Handles duplicate keys spanning key-block boundaries & exact-match priority (e.g. well-known vs wellknown).
 * - Supports raw Uint8Array output for MDD binary resources (no base64 round-trip corruption).
 */
class Mdict extends _mdictBase["default"] {
  constructor(fname, searchOptions = {}) {
    const opts = searchOptions || {};
    super(fname, opts.passcode, opts);
    this.searchOptions = {
      passcode: opts.passcode,
      keyCaseSensitive: opts.keyCaseSensitive,
      stripKey: opts.stripKey,
    };
    this._cachedStripFn = null;
    this._cachedCaseSensitive = null;
  }

  wordCount() {
    return (this.keyHeader && this.keyHeader.entriesNum) || 0;
  }

  _stripKey() {
    if (this._cachedStripFn) return this._cachedStripFn;
    const stripKey =
      this.searchOptions.stripKey !== undefined && this.searchOptions.stripKey !== null
        ? this.searchOptions.stripKey
        : _common["default"].isTrue(this.header.StripKey);
    const regexp = _common["default"].REGEXP_STRIPKEY[this.ext];
    this._cachedStripFn = stripKey
      ? (key) => (key ? key.replace(regexp, "$1") : "")
      : (key) => key || "";
    return this._cachedStripFn;
  }

  _isKeyCaseSensitive() {
    if (this._cachedCaseSensitive !== null) return this._cachedCaseSensitive;
    this._cachedCaseSensitive =
      this.searchOptions.keyCaseSensitive !== undefined && this.searchOptions.keyCaseSensitive !== null
        ? !!this.searchOptions.keyCaseSensitive
        : _common["default"].isTrue(this.header.KeyCaseSensitive);
    return this._cachedCaseSensitive;
  }

  _totalRecordDecompSize() {
    const rbList = this.recordBlockInfoList;
    if (!rbList || !rbList.length) return 0;
    const last = rbList[rbList.length - 1];
    return last.decompAccumulator + last.decompSize;
  }

  _nextRecordOffset(kbid, list, idx) {
    if (idx + 1 < list.length) {
      return list[idx + 1].recordStartOffset;
    }
    if (kbid + 1 < this.keyBlockInfoList.length) {
      const nextList = this._decodeKeyBlockByKBID(kbid + 1);
      if (nextList && nextList.length > 0) {
        return nextList[0].recordStartOffset;
      }
    }
    return this._totalRecordDecompSize();
  }

  /**
   * Find all keyBlock indices whose [firstKey, lastKey] range can contain `word`
   * under the given comparator. Handles duplicate keys spanning block boundaries.
   */
  _findCandidateBlocks(word, sfunc, compareFn) {
    const infoList = this.keyBlockInfoList;
    const n = infoList.length;
    if (n === 0) return [];
    const target = sfunc(word);
    if (!target) return [];

    // Lower bound: first block whose lastKey >= target
    let lo = 0;
    let hi = n - 1;
    let first = -1;
    while (lo <= hi) {
      const mid = lo + ((hi - lo) >> 1);
      const cmpLast = compareFn(target, sfunc(infoList[mid].lastKey));
      if (cmpLast <= 0) {
        first = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (first < 0) return [];

    const candidates = [];
    for (let k = first; k < n; k++) {
      const cmpFirst = compareFn(target, sfunc(infoList[k].firstKey));
      if (cmpFirst < 0) break;
      const cmpLast = compareFn(target, sfunc(infoList[k].lastKey));
      if (cmpLast <= 0) candidates.push(k);
    }
    return candidates;
  }

  /**
   * Binary search within a decoded key block, then expand to all adjacent entries
   * that tie under `compareFn` and pick the highest-fidelity match:
   *   3 = exact string match (keyText === word)
   *   2 = case-insensitive exact match (keyText.toLowerCase() === word.toLowerCase())
   *   1 = stripped match
   */
  _searchInBlock(list, word, sfunc, compareFn) {
    const target = sfunc(word);
    if (!target || !list.length) return -1;

    let left = 0;
    let right = list.length - 1;
    let hit = -1;
    while (left <= right) {
      const mid = left + ((right - left) >> 1);
      const cmp = compareFn(target, sfunc(list[mid].keyText));
      if (cmp > 0) left = mid + 1;
      else if (cmp < 0) right = mid - 1;
      else {
        hit = mid;
        break;
      }
    }
    if (hit < 0) return -1;

    // Expand left and right across ties to prefer exact match over stripped alias
    let l = hit;
    while (l > 0 && compareFn(target, sfunc(list[l - 1].keyText)) === 0) l--;
    let r = hit;
    while (r + 1 < list.length && compareFn(target, sfunc(list[r + 1].keyText)) === 0) r++;

    const lowerWord = word.toLowerCase();
    let bestIdx = l;
    let bestScore = -1;
    for (let i = l; i <= r; i++) {
      const kt = list[i].keyText;
      let score = 1;
      if (kt === word) score = 3;
      else if (kt.toLowerCase() === lowerWord) score = 2;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
        if (score === 3) break;
      }
    }
    return bestIdx;
  }

  _lookupKID(word) {
    const sfunc = this._stripKey();
    const caseSensitive = this._isKeyCaseSensitive();
    const comparators = caseSensitive
      ? [_common["default"].normalUpperCaseWordCompare]
      : [_common["default"].wordCompare, _common["default"].normalUpperCaseWordCompare];

    const lowerWord = word.toLowerCase();
    let fallbackHit = null;

    for (const cmp of comparators) {
      const blocks = this._findCandidateBlocks(word, sfunc, cmp);
      for (const kbid of blocks) {
        const list = this._decodeKeyBlockByKBID(kbid);
        const idx = this._searchInBlock(list, word, sfunc, cmp);
        if (idx >= 0) {
          const kt = list[idx].keyText;
          const rec = { kbid, idx, list };
          if (kt === word) return rec;
          if (!fallbackHit || (kt.toLowerCase() === lowerWord && fallbackHit.list[fallbackHit.idx].keyText.toLowerCase() !== lowerWord)) {
            fallbackHit = rec;
          }
        }
      }
      if (fallbackHit) return fallbackHit;
    }
    return undefined;
  }

  lookup(word) {
    const record = this._lookupKID(word);
    if (!record) {
      return { keyText: word, definition: null };
    }
    const { kbid, idx, list } = record;
    const item = list[idx];
    const rid = this._reduceRecordBlock(item.recordStartOffset);
    const nextStart = this._nextRecordOffset(kbid, list, idx);
    return this._decodeRecordBlockByRBID(rid, item.keyText, item.recordStartOffset, nextStart, false);
  }

  /** Raw binary lookup for MDD assets — returns Uint8Array directly without base64 round-trip */
  lookupRaw(key) {
    const record = this._lookupKID(key);
    if (!record) {
      return { keyText: key, data: null };
    }
    const { kbid, idx, list } = record;
    const item = list[idx];
    const rid = this._reduceRecordBlock(item.recordStartOffset);
    const nextStart = this._nextRecordOffset(kbid, list, idx);
    const res = this._decodeRecordBlockByRBID(rid, item.keyText, item.recordStartOffset, nextStart, true);
    return { keyText: res.keyText, data: res.definition };
  }

  isExist(key) {
    return !!this._lookupKID(key);
  }

  keys() {
    if (this.ext === "mdx") {
      const all = this._decodeKeyBlock(true);
      return all.map((x) => x.keyText);
    }
    return [];
  }

  rangeKeyWords() {
    return this._decodeKeyBlock(true);
  }
}

exports["default"] = Mdict;
