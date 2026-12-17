.pragma library

// Port of Rofi 2.x drun filter + sort (helper.c + drun.c)
// Defaults match stock rofi -dump-config:
//   matching: normal, normalize-match: false, tokenize: true, sort: false
//   sorting-method: normal, drun-match-fields: name,generic,exec,categories,keywords

var FUZZY_SCORER_MAX_LENGTH = 256;
var MIN_SCORE = -2147483647;
var LEADING_GAP_SCORE = -4;
var GAP_SCORE = -5;
var WORD_START_SCORE = 50;
var NON_WORD_SCORE = 40;
var CAMEL_SCORE = WORD_START_SCORE + GAP_SCORE - 1;
var CONSECUTIVE_SCORE = WORD_START_SCORE + GAP_SCORE;
var PATTERN_NON_START_MULTIPLIER = 1;
var PATTERN_START_MULTIPLIER = 2;

var CC_NON_WORD = 0;
var CC_LOWER = 1;
var CC_UPPER = 2;
var CC_DIGIT = 3;

var DEFAULT_MATCH_FIELDS = {
    name: true,
    generic: true,
    exec: true,
    categories: true,
    keywords: true,
    comment: false
};

var ALL_MATCH_FIELDS = {
    name: true,
    generic: true,
    exec: true,
    categories: true,
    keywords: true,
    comment: true
};

// Reusable scratch buffers to avoid allocations in hot scoring/sorting loops.
var _levColumn = new Int32Array(256);
var _fzfScore = new Int32Array(FUZZY_SCORER_MAX_LENGTH);
var _fzfDp = new Int32Array(FUZZY_SCORER_MAX_LENGTH);
var _sortKeys = new Float64Array(256);
var _hasTypedSort = typeof _sortKeys.sort === "function";
var _qsortStack = new Int32Array(64);
var _uniStamp = new Int32Array(64);
var _biStamp = new Int32Array(4096);
var _stampEpoch = 0;
var EMPTY_LIST = [];

function zeroInt32(arr) {
    for (var i = 0; i < arr.length; i++)
        arr[i] = 0;
}

// Sort arr[0..count-1] ascending in-place; uses native TypedArray.sort in V8 and fast
// zero-allocation iterative quicksort + insertion sort in runtimes without it (e.g. Qt 6 QV4).
function sortFloat64Prefix(arr, count) {
    if (count <= 1)
        return;
    if (_hasTypedSort) {
        arr.subarray(0, count).sort();
        return;
    }
    var stack = _qsortStack;
    var sp = 0;
    stack[sp++] = 0;
    stack[sp++] = count - 1;
    while (sp > 0) {
        var hi = stack[--sp];
        var lo = stack[--sp];
        while (hi - lo > 16) {
            var mid = (lo + hi) >>> 1;
            var a = arr[lo];
            var b = arr[mid];
            var c = arr[hi];
            // Median-of-3 pivot.
            var pivot;
            if (a < b) {
                pivot = b < c ? b : (a < c ? c : a);
            } else {
                pivot = a < c ? a : (b < c ? c : b);
            }
            var i = lo;
            var j = hi;
            while (i <= j) {
                while (arr[i] < pivot) i++;
                while (arr[j] > pivot) j--;
                if (i <= j) {
                    var t = arr[i];
                    arr[i] = arr[j];
                    arr[j] = t;
                    i++;
                    j--;
                }
            }
            // Push larger partition, loop on smaller to bound stack depth to O(log N).
            if (j - lo < hi - i) {
                if (i < hi) {
                    stack[sp++] = i;
                    stack[sp++] = hi;
                }
                hi = j;
            } else {
                if (lo < j) {
                    stack[sp++] = lo;
                    stack[sp++] = j;
                }
                lo = i;
            }
        }
        // Insertion sort for small partitions.
        for (var k = lo + 1; k <= hi; k++) {
            var v = arr[k];
            var m = k - 1;
            while (m >= lo && arr[m] > v) {
                arr[m + 1] = arr[m];
                m--;
            }
            arr[m + 1] = v;
        }
    }
}

// Compact 6-bit slot table for ASCII characters (0 = separator/unindexed, 1..63 = indexed).
// Because '\x00' maps to 0, bigrams never cross field boundaries inside allLower.
var _charSlot = (function() {
    var t = new Uint8Array(128);
    var i;
    for (i = 0; i < 26; i++)
        t[97 + i] = 1 + i; // a-z -> 1..26
    for (i = 0; i < 10; i++)
        t[48 + i] = 27 + i; // 0-9 -> 27..36
    var punct = " -_./+:'()@&,#[]~!?*=$%;\"<>";
    for (i = 0; i < punct.length; i++)
        t[punct.charCodeAt(i)] = 37 + i; // 37..63
    return t;
})();

// Cached collator when Intl is available (much faster than repeated localeCompare).
var _collator = (typeof Intl !== "undefined" && Intl.Collator) ? new Intl.Collator() : null;
var _matchFieldsCache = {};

function compareNames(a, b) {
    if (a === b)
        return 0;
    return _collator ? _collator.compare(a, b) : a.localeCompare(b);
}

// 32-bit bitmask of lowercase ASCII letters (a-z -> bits 0..25, exact 1-to-1)
// and digits (0-9 -> bits 26..31 folded).
function asciiBitmask(lowerStr) {
    var mask = 0;
    var len = lowerStr.length;
    for (var i = 0; i < len; i++) {
        var c = lowerStr.charCodeAt(i);
        if (c >= 97 && c <= 122)
            mask |= (1 << (c - 97));
        else if (c >= 48 && c <= 57)
            mask |= (1 << (26 + ((c - 48) % 6)));
    }
    return mask;
}

// Fast lookup table for Cyrillic -> US QWERTY physical key mapping.
var _ruMap = (function() {
    var russian = "ёйцукенгшщзхъфывапролджэячсмитьбю";
    var english = "`qwertyuiop[]asdfghjkl;'zxcvbnm,.";
    var shifted = "~QWERTYUIOP{}ASDFGHJKL:\"ZXCVBNM<>";
    var table = {};
    for (var i = 0; i < russian.length; i++) {
        var lo = russian.charAt(i);
        var hi = lo.toUpperCase();
        table[lo] = english.charAt(i);
        table[hi] = shifted.charAt(i);
    }
    return table;
})();

function optionValue(options, key, fallback) {
    if (!options || options[key] === undefined)
        return fallback;
    return options[key];
}

// Physical key equivalents for the standard Russian and US English layouts.
function remapRussianKeyboard(text) {
    var str = String(text || "");
    var len = str.length;
    var first = -1;
    for (var i = 0; i < len; i++) {
        var code = str.charCodeAt(i);
        if (code >= 0x0401 && code <= 0x0451 && _ruMap[str.charAt(i)] !== undefined) {
            first = i;
            break;
        }
    }
    if (first === -1)
        return str;

    var out = first > 0 ? str.slice(0, first) : "";
    for (var j = first; j < len; j++) {
        var ch = str.charAt(j);
        var mapped = _ruMap[ch];
        out += mapped !== undefined ? mapped : ch;
    }
    return out;
}

function hasSurrogate(str) {
    for (var i = 0; i < str.length; i++) {
        var c = str.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdfff)
            return true;
    }
    return false;
}

function toCodePoints(text) {
    var points = [];
    var str = String(text || "");
    for (var i = 0; i < str.length; ) {
        var cp = str.codePointAt(i);
        points.push(String.fromCodePoint(cp));
        i += cp > 0xffff ? 2 : 1;
    }
    return points;
}

// helper.c utf8_helper_simplify_string
function simplifyString(text) {
    if (!text)
        return "";

    var str = String(text);
    // Fast path for pure ASCII: NFD decomposition is identity.
    var len = str.length;
    var ascii = true;
    for (var k = 0; k < len; k++) {
        if (str.charCodeAt(k) > 127) {
            ascii = false;
            break;
        }
    }
    if (ascii)
        return str;

    var out = "";
    var chars = toCodePoints(str);
    for (var i = 0; i < chars.length; i++) {
        var decomposed = chars[i].normalize("NFD");
        out += decomposed.charAt(0);
    }
    return out;
}

function escapeRegex(input) {
    return String(input).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// helper.c glob_to_regex
function globToRegex(input) {
    var escaped = escapeRegex(input);
    var chars = toCodePoints(escaped);
    var pattern = "";

    for (var i = 0; i < chars.length; i++) {
        var ch = chars[i];
        if (ch === "\\" && i + 1 < chars.length) {
            var next = chars[i + 1];
            if (next === "*") {
                pattern += ".";
                i++;
                continue;
            }
            if (next === "?") {
                pattern += "S";
                i++;
                continue;
            }
        }
        pattern += ch;
    }

    return pattern;
}

// helper.c fuzzy_to_regex
function fuzzyToRegex(input) {
    var escaped = escapeRegex(input);
    var chars = toCodePoints(escaped);
    if (chars.length === 0)
        return ".*";

    var pattern = "";
    for (var i = 0; i < chars.length; i++) {
        if (i > 0)
            pattern += ".*?";

        if (chars[i] === "\\" && i + 1 < chars.length) {
            pattern += "(" + chars[i] + chars[i + 1] + ")";
            i++;
        } else {
            pattern += "(" + chars[i] + ")";
        }
    }

    return pattern;
}

function prefixRegex(input) {
    return "\\b" + escapeRegex(input);
}

function compileRegex(source, options) {
    var normalizeMatch = optionValue(options, "normalizeMatch", false) === true;
    var caseSensitive = optionValue(options, "caseSensitive", false) === true;
    var pattern = normalizeMatch ? simplifyString(source) : source;
    var flags = caseSensitive ? "" : "i";

    try {
        return new RegExp(pattern, flags);
    } catch (e) {
        return new RegExp(escapeRegex(pattern), flags);
    }
}

function createMatchRegex(token, options) {
    var method = optionValue(options, "matchingMethod", "normal");
    var normalizeMatch = optionValue(options, "normalizeMatch", false) === true;
    var source = normalizeMatch ? simplifyString(token) : token;
    var pattern;

    switch (method) {
    case "glob":
        pattern = globToRegex(source);
        break;
    case "regex":
        pattern = source;
        break;
    case "fuzzy":
        pattern = fuzzyToRegex(source);
        break;
    case "prefix":
        pattern = prefixRegex(source);
        break;
    case "normal":
    default:
        pattern = escapeRegex(source);
        break;
    }

    return compileRegex(pattern, options);
}

// Fast subsequence matcher for fuzzy matching without RegExp backtracking.
function isSubsequenceStr(needle, haystack) {
    var pos = 0;
    var len = needle.length;
    for (var i = 0; i < len; i++) {
        pos = haystack.indexOf(needle.charAt(i), pos);
        if (pos === -1)
            return false;
        pos++;
    }
    return true;
}

function isSubsequenceChars(chars, haystack) {
    var pos = 0;
    var len = chars.length;
    for (var i = 0; i < len; i++) {
        pos = haystack.indexOf(chars[i], pos);
        if (pos === -1)
            return false;
        pos++;
    }
    return true;
}

function anySubsequenceChars(chars, values) {
    var vLen = values.length;
    for (var i = 0; i < vLen; i++) {
        var v = values[i];
        if (v && isSubsequenceChars(chars, v))
            return true;
    }
    return false;
}

function isSubsequencePts(needlePts, haystack) {
    var pos = 0;
    var len = needlePts.length;
    for (var i = 0; i < len; i++) {
        var ch = needlePts[i];
        pos = haystack.indexOf(ch, pos);
        if (pos === -1)
            return false;
        pos += ch.length;
    }
    return true;
}

function createTokenMatcher(raw, options) {
    var method = optionValue(options, "matchingMethod", "normal");
    var normalizeMatch = optionValue(options, "normalizeMatch", false) === true;
    var caseSensitive = optionValue(options, "caseSensitive", false) === true;
    var source = normalizeMatch ? simplifyString(raw) : raw;
    var needle = caseSensitive ? source : source.toLowerCase();
    var lowerNeedle = caseSensitive ? source.toLowerCase() : needle;
    var mask = asciiBitmask(lowerNeedle);
    var singleLetterBit = 0;
    if (!caseSensitive && needle.length === 1) {
        var c0 = needle.charCodeAt(0);
        if (c0 >= 97 && c0 <= 122)
            singleLetterBit = 1 << (c0 - 97);
    }

    if (method === "normal") {
        var noNul = lowerNeedle.indexOf("\x00") === -1;
        return {
            kind: "normal",
            raw: raw,
            options: options,
            needle: needle,
            lowerNeedle: lowerNeedle,
            mask: mask,
            singleLetterBit: singleLetterBit,
            canBlobReject: noNul,
            canListBlob: !caseSensitive && noNul,
            canMaskReject: mask !== 0,
            regex: null
        };
    }
    if (method === "fuzzy") {
        var pts = hasSurrogate(needle) ? toCodePoints(needle) : null;
        var lowerPts = caseSensitive ? (hasSurrogate(lowerNeedle) ? toCodePoints(lowerNeedle) : null) : pts;
        var needleChars = null;
        if (!pts && needle.length > 0) {
            needleChars = new Array(needle.length);
            for (var nc = 0; nc < needle.length; nc++)
                needleChars[nc] = needle.charAt(nc);
        }
        return {
            kind: "fuzzy",
            raw: raw,
            options: options,
            needle: needle,
            needleChars: needleChars,
            lowerNeedle: lowerNeedle,
            pts: pts,
            lowerPts: lowerPts,
            mask: mask,
            singleLetterBit: singleLetterBit,
            canBlobReject: lowerNeedle.indexOf("\x00") === -1 && lowerNeedle.indexOf("\n") === -1 && lowerNeedle.indexOf("\r") === -1,
            canListBlob: false,
            canMaskReject: mask !== 0,
            regex: null
        };
    }
    if (method === "prefix") {
        return {
            kind: "prefix",
            raw: raw,
            options: options,
            needle: needle,
            lowerNeedle: lowerNeedle,
            mask: mask,
            singleLetterBit: 0,
            canBlobReject: lowerNeedle.indexOf("\x00") === -1,
            canListBlob: false,
            canMaskReject: mask !== 0,
            regex: createMatchRegex(raw, options)
        };
    }
    return {
        kind: "regex",
        raw: raw,
        options: options,
        needle: needle,
        lowerNeedle: lowerNeedle,
        mask: 0,
        singleLetterBit: 0,
        canBlobReject: false,
        canListBlob: false,
        canMaskReject: false,
        regex: createMatchRegex(raw, options)
    };
}

// helper.c create_regex, with an additional keyboard-layout match.
function createRegex(input, options) {
    var negateChar = optionValue(options, "matchingNegateChar", "-");
    var invert = 0;
    var token = String(input || "");

    if (negateChar && negateChar.length > 0 && token.charAt(0) === negateChar) {
        invert = 1;
        token = token.slice(1);
    }

    var remapped = remapRussianKeyboard(token);
    var primary = createTokenMatcher(token, options);
    var layout = remapped !== token ? createTokenMatcher(remapped, options) : null;

    return {
        primary: primary,
        layout: layout,
        regex: primary.regex,
        layoutRegex: layout ? layout.regex : null,
        invert: invert
    };
}

// helper.c helper_tokenize
function createTokens(pattern, options) {
    if (!pattern)
        return [];

    var tokenize = optionValue(options, "tokenize", true) !== false;
    if (!tokenize)
        return [createRegex(pattern, options)];

    var parts = String(pattern).trim().split(/\s+/);
    var tokens = [];
    for (var i = 0; i < parts.length; i++) {
        if (parts[i].length > 0)
            tokens.push(createRegex(parts[i], options));
    }
    return tokens;
}

function testMatcher(matcher, haystack, origHaystack, noNewline) {
    var kind = matcher.kind;
    if (kind === "normal")
        return haystack.indexOf(matcher.needle) !== -1;
    if (kind === "fuzzy") {
        if (matcher.needle.length === 0)
            return true;
        if (noNewline || (haystack.indexOf("\n") === -1 && haystack.indexOf("\r") === -1)) {
            if (matcher.pts)
                return isSubsequencePts(matcher.pts, haystack);
            return matcher.needleChars
                ? isSubsequenceChars(matcher.needleChars, haystack)
                : isSubsequenceStr(matcher.needle, haystack);
        }
        if (!matcher.regex)
            matcher.regex = createMatchRegex(matcher.raw, matcher.options);
        matcher.regex.lastIndex = 0;
        return matcher.regex.test(origHaystack);
    }
    if (kind === "prefix") {
        if (haystack.indexOf(matcher.needle) === -1)
            return false;
        matcher.regex.lastIndex = 0;
        return matcher.regex.test(origHaystack);
    }
    matcher.regex.lastIndex = 0;
    return matcher.regex.test(origHaystack);
}

function blobMightMatch(matcher, blob, blobMask) {
    if (matcher.canMaskReject && (blobMask & matcher.mask) !== matcher.mask)
        return false;
    if (!matcher.canBlobReject)
        return true;
    var ln = matcher.lowerNeedle;
    if (matcher.kind === "fuzzy") {
        if (ln.length === 0)
            return true;
        return matcher.lowerPts
            ? isSubsequencePts(matcher.lowerPts, blob)
            : isSubsequenceStr(ln, blob);
    }
    return blob.indexOf(ln) !== -1;
}

function matchSingleValue(token, haystack, origHaystack) {
    if (!haystack)
        return false;
    var match = testMatcher(token.primary, haystack, origHaystack);
    if (!match && token.layout)
        match = testMatcher(token.layout, haystack, origHaystack);
    return token.invert ? !match : match;
}

function matchSingleValueMasked(token, haystack, origHaystack, fieldMask, noNewline) {
    if (!haystack)
        return false;
    var p = token.primary;
    var match = false;
    if (!p.canMaskReject || (fieldMask & p.mask) === p.mask) {
        if (p.singleLetterBit !== 0)
            match = true;
        else
            match = testMatcher(p, haystack, origHaystack, noNewline);
    }
    if (!match && token.layout) {
        var l = token.layout;
        if (!l.canMaskReject || (fieldMask & l.mask) === l.mask) {
            if (l.singleLetterBit !== 0)
                match = true;
            else
                match = testMatcher(l, haystack, origHaystack, noNewline);
        }
    }
    return match;
}

function matchValueList(token, values, origValues) {
    for (var i = 0; i < values.length; i++) {
        if (values[i] && matchSingleValue(token, values[i], origValues[i]))
            return true;
    }
    return false;
}

function matchValueListMasked(token, values, origValues, listBlob, listMask, noNewline) {
    var p = token.primary;
    var l = token.layout;
    var pCan = !p.canMaskReject || (listMask & p.mask) === p.mask;
    var lCan = l !== null && (!l.canMaskReject || (listMask & l.mask) === l.mask);
    if (!pCan && !lCan)
        return false;

    if (pCan) {
        if (p.singleLetterBit !== 0)
            return true;
        if (p.canListBlob) {
            if (listBlob.indexOf(p.needle) !== -1)
                return true;
            pCan = false;
        } else if (p.kind === "fuzzy" && noNewline && p.needleChars && p.needle === p.lowerNeedle) {
            if (!isSubsequenceChars(p.needleChars, listBlob))
                pCan = false;
        }
    }
    if (lCan) {
        if (l.singleLetterBit !== 0)
            return true;
        if (l.canListBlob) {
            if (listBlob.indexOf(l.needle) !== -1)
                return true;
            lCan = false;
        } else if (l.kind === "fuzzy" && noNewline && l.needleChars && l.needle === l.lowerNeedle) {
            if (!isSubsequenceChars(l.needleChars, listBlob))
                lCan = false;
        }
    }
    if (!pCan && !lCan)
        return false;

    for (var i = 0; i < values.length; i++) {
        var v = values[i];
        if (!v)
            continue;
        if (pCan && testMatcher(p, v, origValues[i], noNewline))
            return true;
        if (lCan && testMatcher(l, v, origValues[i], noNewline))
            return true;
    }
    return false;
}

function joinLowerList(arr) {
    var len = arr.length;
    if (len === 0)
        return "";
    if (len === 1)
        return arr[0];
    var out = arr[0];
    for (var i = 1; i < len; i++) {
        var s = arr[i];
        if (s)
            out = out ? (out + "\x00" + s) : s;
    }
    return out;
}

function buildAllLower(nameLower, genericLower, execLower, catBlob, kwBlob, commentLower) {
    var out = nameLower;
    if (genericLower) out = out ? (out + "\x00" + genericLower) : genericLower;
    if (execLower) out = out ? (out + "\x00" + execLower) : execLower;
    if (catBlob) out = out ? (out + "\x00" + catBlob) : catBlob;
    if (kwBlob) out = out ? (out + "\x00" + kwBlob) : kwBlob;
    if (commentLower) out = out ? (out + "\x00" + commentLower) : commentLower;
    return out;
}

// Lazily build and cache normalized fields when normalizeMatch is enabled.
function getNormalizedFields(app) {
    if (app._norm)
        return app._norm;

    var name = simplifyString(app.name);
    var genericName = simplifyString(app.genericName);
    var exec = simplifyString(app.exec);
    var comment = simplifyString(app.comment);
    var catLen = app.categories.length;
    var categories = new Array(catLen);
    var categoriesLower = new Array(catLen);
    for (var i = 0; i < catLen; i++) {
        categories[i] = simplifyString(app.categories[i]);
        categoriesLower[i] = categories[i].toLowerCase();
    }
    var kwLen = app.keywords.length;
    var keywords = new Array(kwLen);
    var keywordsLower = new Array(kwLen);
    for (var j = 0; j < kwLen; j++) {
        keywords[j] = simplifyString(app.keywords[j]);
        keywordsLower[j] = keywords[j].toLowerCase();
    }

    var nameLower = name.toLowerCase();
    var genericLower = genericName.toLowerCase();
    var execLower = exec.toLowerCase();
    var commentLower = comment.toLowerCase();
    var catBlob = joinLowerList(categoriesLower);
    var kwBlob = joinLowerList(keywordsLower);
    var allLower = buildAllLower(nameLower, genericLower, execLower, catBlob, kwBlob, commentLower);

    var nameMask = asciiBitmask(nameLower);
    var genMask = asciiBitmask(genericLower);
    var execMask = asciiBitmask(execLower);
    var commMask = asciiBitmask(commentLower);
    var catMask = asciiBitmask(catBlob);
    var kwMask = asciiBitmask(kwBlob);

    app._norm = {
        name: name,
        genericName: genericName,
        exec: exec,
        comment: comment,
        categories: categories,
        keywords: keywords,
        nameLower: nameLower,
        genericLower: genericLower,
        execLower: execLower,
        commentLower: commentLower,
        categoriesLower: categoriesLower,
        keywordsLower: keywordsLower,
        catBlob: catBlob,
        kwBlob: kwBlob,
        allLower: allLower,
        nameMask: nameMask,
        genMask: genMask,
        execMask: execMask,
        commMask: commMask,
        catMask: catMask,
        kwMask: kwMask,
        allMask: nameMask | genMask | execMask | commMask | catMask | kwMask,
        noNewline: allLower.indexOf("\n") === -1 && allLower.indexOf("\r") === -1
    };
    return app._norm;
}

// Ensure pre-indexed lowercase fields and per-field bitmasks exist even if a caller passed an unprepared object.
function ensureIndexed(app) {
    if (app.nameMask !== undefined)
        return app;
    var name = app.name || "";
    var genericName = app.genericName || "";
    var exec = app.exec || "";
    var comment = app.comment || "";
    var categories = app.categories || [];
    var keywords = app.keywords || [];
    var nameLower = app.nameLower !== undefined ? app.nameLower : name.toLowerCase();
    var genericLower = app.genericLower !== undefined ? app.genericLower : genericName.toLowerCase();
    var execLower = app.execLower !== undefined ? app.execLower : exec.toLowerCase();
    var commentLower = app.commentLower !== undefined ? app.commentLower : comment.toLowerCase();
    var categoriesLower = app.categoriesLower;
    if (!categoriesLower) {
        categoriesLower = new Array(categories.length);
        for (var i = 0; i < categories.length; i++)
            categoriesLower[i] = categories[i] ? String(categories[i]).toLowerCase() : "";
    }
    var keywordsLower = app.keywordsLower;
    if (!keywordsLower) {
        keywordsLower = new Array(keywords.length);
        for (var j = 0; j < keywords.length; j++)
            keywordsLower[j] = keywords[j] ? String(keywords[j]).toLowerCase() : "";
    }
    var catBlob = joinLowerList(categoriesLower);
    var kwBlob = joinLowerList(keywordsLower);
    var allLower = app.allLower !== undefined
        ? app.allLower
        : buildAllLower(nameLower, genericLower, execLower, catBlob, kwBlob, commentLower);
    var nameMask = asciiBitmask(nameLower);
    var genMask = asciiBitmask(genericLower);
    var execMask = asciiBitmask(execLower);
    var commMask = asciiBitmask(commentLower);
    var catMask = asciiBitmask(catBlob);
    var kwMask = asciiBitmask(kwBlob);

    app.nameLower = nameLower;
    app.genericLower = genericLower;
    app.execLower = execLower;
    app.commentLower = commentLower;
    app.categoriesLower = categoriesLower;
    app.keywordsLower = keywordsLower;
    app.catBlob = catBlob;
    app.kwBlob = kwBlob;
    app.allLower = allLower;
    app.nameMask = nameMask;
    app.genMask = genMask;
    app.execMask = execMask;
    app.commMask = commMask;
    app.catMask = catMask;
    app.kwMask = kwMask;
    app.allMask = nameMask | genMask | execMask | commMask | catMask | kwMask;
    app.noNewline = allLower.indexOf("\n") === -1 && allLower.indexOf("\r") === -1;
    return app;
}

// Build flat ASCII unigram + bigram inverted index (and non-ASCII posting list) for O(candidates) search.
function getInvertedIndex(applications, normalized) {
    if (normalized) {
        if (applications._normInvIdx)
            return applications._normInvIdx;
    } else {
        if (applications._invIdx)
            return applications._invIdx;
    }

    var len = applications.length;
    var unigrams = new Array(64);
    var bigrams = new Array(4096);
    var nonAscii = [];
    var slotTable = _charSlot;
    var uStamp = _uniStamp;
    var bStamp = _biStamp;

    for (var i = 0; i < len; i++) {
        var src = normalized ? getNormalizedFields(applications[i]) : ensureIndexed(applications[i]);
        var blob = src.allLower;
        var blen = blob.length;
        if (blen === 0)
            continue;

        var epoch = ++_stampEpoch;
        if (epoch >= 0x3fffffff) {
            zeroInt32(uStamp);
            zeroInt32(bStamp);
            _stampEpoch = 1;
            epoch = 1;
        }

        var prevSlot = 0;
        var hasNonAscii = false;
        for (var j = 0; j < blen; j++) {
            var c = blob.charCodeAt(j);
            if (c < 128) {
                var s = slotTable[c];
                if (s !== 0) {
                    if (uStamp[s] !== epoch) {
                        uStamp[s] = epoch;
                        var uList = unigrams[s];
                        if (uList === undefined)
                            unigrams[s] = [i];
                        else
                            uList.push(i);
                    }
                    if (prevSlot !== 0) {
                        var bi = (prevSlot << 6) | s;
                        if (bStamp[bi] !== epoch) {
                            bStamp[bi] = epoch;
                            var bList = bigrams[bi];
                            if (bList === undefined)
                                bigrams[bi] = [i];
                            else
                                bList.push(i);
                        }
                    }
                }
                prevSlot = s;
            } else {
                hasNonAscii = true;
                prevSlot = 0;
            }
        }
        if (hasNonAscii)
            nonAscii.push(i);
    }

    var idx = {
        unigrams: unigrams,
        bigrams: bigrams,
        nonAscii: nonAscii
    };
    if (normalized)
        applications._normInvIdx = idx;
    else
        applications._invIdx = idx;
    return idx;
}

// Intersect two strictly ascending integer arrays.
function intersectSorted(a, b) {
    var aLen = a.length;
    var bLen = b.length;
    if (aLen === 0 || bLen === 0)
        return EMPTY_LIST;
    // Keep the shorter array on the outer side.
    if (aLen > bLen) {
        var tmp = a; a = b; b = tmp;
        var tl = aLen; aLen = bLen; bLen = tl;
    }
    var out = [];
    // Binary search when b is much larger than a; two-pointer scan otherwise.
    if (bLen > (aLen << 3)) {
        var lo = 0;
        for (var k = 0; k < aLen; k++) {
            var target = a[k];
            var hi = bLen - 1;
            if (lo > hi || target > b[hi])
                break;
            if (target < b[lo])
                continue;
            // Galloping search forward from lo.
            var step = 1;
            var bound = lo;
            while (bound < hi && b[bound] < target) {
                lo = bound;
                bound += step;
                step <<= 1;
            }
            if (bound > hi)
                bound = hi;
            var l = lo;
            var r = bound;
            while (l <= r) {
                var mid = (l + r) >>> 1;
                var mv = b[mid];
                if (mv === target) {
                    out.push(target);
                    lo = mid + 1;
                    break;
                }
                if (mv < target)
                    l = mid + 1;
                else
                    r = mid - 1;
            }
            if (l > r)
                lo = l;
        }
        return out;
    }

    var i = 0;
    var j = 0;
    while (i < aLen && j < bLen) {
        var av = a[i];
        var bv = b[j];
        if (av === bv) {
            out.push(av);
            i++;
            j++;
        } else if (av < bv) {
            i++;
        } else {
            j++;
        }
    }
    return out;
}

// Union two strictly ascending integer arrays.
function unionSorted(a, b) {
    var aLen = a.length;
    var bLen = b.length;
    if (aLen === 0)
        return b;
    if (bLen === 0)
        return a;
    if (a === b)
        return a;
    var out = [];
    var i = 0;
    var j = 0;
    while (i < aLen && j < bLen) {
        var av = a[i];
        var bv = b[j];
        if (av === bv) {
            out.push(av);
            i++;
            j++;
        } else if (av < bv) {
            out.push(av);
            i++;
        } else {
            out.push(bv);
            j++;
        }
    }
    while (i < aLen) out.push(a[i++]);
    while (j < bLen) out.push(b[j++]);
    return out;
}

function getMatcherCandidates(matcher, invIdx, caseSensitive) {
    var kind = matcher.kind;
    if (kind === "regex")
        return null;

    var ln = matcher.lowerNeedle;
    var len = ln.length;
    if (len === 0)
        return null;

    var slotTable = _charSlot;
    var unigrams = invIdx.unigrams;
    var bigrams = invIdx.bigrams;
    var best1 = null;
    var best2 = null;
    var hasNonAscii = false;
    var i, c, s, list;

    if (kind === "normal" || kind === "prefix") {
        var prevSlot = 0;
        var sawBigram = false;
        for (i = 0; i < len; i++) {
            c = ln.charCodeAt(i);
            if (c < 128) {
                s = slotTable[c];
                if (s !== 0 && prevSlot !== 0) {
                    sawBigram = true;
                    list = bigrams[(prevSlot << 6) | s];
                    if (list === undefined)
                        return EMPTY_LIST;
                    if (best1 === null) {
                        best1 = list;
                    } else if (list !== best1) {
                        if (list.length < best1.length) {
                            best2 = best1;
                            best1 = list;
                        } else if (best2 === null || (list !== best2 && list.length < best2.length)) {
                            best2 = list;
                        }
                    }
                }
                prevSlot = s;
            } else {
                hasNonAscii = true;
                prevSlot = 0;
            }
        }

        if (!sawBigram) {
            for (i = 0; i < len; i++) {
                c = ln.charCodeAt(i);
                if (c < 128) {
                    s = slotTable[c];
                    if (s !== 0) {
                        list = unigrams[s];
                        if (list === undefined)
                            return EMPTY_LIST;
                        if (best1 === null) {
                            best1 = list;
                        } else if (list !== best1) {
                            if (list.length < best1.length) {
                                best2 = best1;
                                best1 = list;
                            } else if (best2 === null || (list !== best2 && list.length < best2.length)) {
                                best2 = list;
                            }
                        }
                    }
                }
            }
        }
    } else if (kind === "fuzzy") {
        for (i = 0; i < len; i++) {
            c = ln.charCodeAt(i);
            if (c < 128) {
                s = slotTable[c];
                if (s !== 0) {
                    list = unigrams[s];
                    if (list === undefined)
                        return EMPTY_LIST;
                    if (best1 === null) {
                        best1 = list;
                    } else if (list !== best1) {
                        if (list.length < best1.length) {
                            best2 = best1;
                            best1 = list;
                        } else if (best2 === null || (list !== best2 && list.length < best2.length)) {
                            best2 = list;
                        }
                    }
                }
            } else {
                hasNonAscii = true;
            }
        }
    }

    if (hasNonAscii && !caseSensitive) {
        var na = invIdx.nonAscii;
        if (na.length === 0)
            return EMPTY_LIST;
        if (best1 === null) {
            best1 = na;
        } else if (na.length < best1.length) {
            best2 = best1;
            best1 = na;
        } else if (best2 === null || na.length < best2.length) {
            best2 = na;
        }
    }

    if (best1 === null)
        return null;
    if (best2 !== null && best1.length > 24)
        return intersectSorted(best1, best2);
    return best1;
}

function selectCandidates(tokens, applications, normalizeMatch, caseSensitive) {
    if (applications._indexedByName !== true || applications.length === 0)
        return null;

    var invIdx = getInvertedIndex(applications, normalizeMatch);
    var best1 = null;
    var best2 = null;
    var tLen = tokens.length;

    for (var t = 0; t < tLen; t++) {
        var token = tokens[t];
        if (token.invert !== 0)
            continue;
        var c1 = getMatcherCandidates(token.primary, invIdx, caseSensitive);
        var cand;
        if (token.layout !== null) {
            var c2 = getMatcherCandidates(token.layout, invIdx, caseSensitive);
            if (c1 === null || c2 === null)
                cand = null;
            else if (c1.length === 0)
                cand = c2;
            else if (c2.length === 0)
                cand = c1;
            else
                cand = unionSorted(c1, c2);
        } else {
            cand = c1;
        }

        if (cand === null)
            continue;
        if (cand.length === 0)
            return EMPTY_LIST;
        if (best1 === null) {
            best1 = cand;
        } else if (cand !== best1) {
            if (cand.length < best1.length) {
                best2 = best1;
                best1 = cand;
            } else if (best2 === null || (cand !== best2 && cand.length < best2.length)) {
                best2 = cand;
            }
        }
    }

    if (best1 === null)
        return null;
    if (best2 !== null && best1.length > 24)
        return intersectSorted(best1, best2);
    return best1;
}

// Resolve historyMap into O(1) typed arrays on indexed applications (O(|historyMap|) instead of O(N)).
function prepareHistoryStamps(applications, historyMap) {
    if (!historyMap)
        return 0;
    var hasAny = false;
    var k;
    for (k in historyMap) {
        hasAny = true;
        break;
    }
    if (!hasAny)
        return 0;

    var idMap = applications._idMap;
    var hStamp = applications._histStamp;
    var hVal = applications._histVal;
    var epoch = ++applications._histEpoch;
    if (epoch >= 0x3fffffff) {
        zeroInt32(hStamp);
        applications._histEpoch = 1;
        epoch = 1;
    }

    for (k in historyMap) {
        var mapped = idMap[k];
        if (mapped === undefined)
            continue;
        if (typeof mapped === "number") {
            if (hStamp[mapped] !== epoch) {
                hStamp[mapped] = epoch;
                hVal[mapped] = historySortIndex(applications[mapped], historyMap);
            }
        } else {
            for (var m = 0; m < mapped.length; m++) {
                var idx = mapped[m];
                if (hStamp[idx] !== epoch) {
                    hStamp[idx] = epoch;
                    hVal[idx] = historySortIndex(applications[idx], historyMap);
                }
            }
        }
    }
    return epoch;
}

function resolveMatchFields(options) {
    if (options && options.matchFields)
        return options.matchFields;
    return DEFAULT_MATCH_FIELDS;
}

// Single-pass token match + field rank for an app.
// Returns -1 if the app does not match, or the worst field rank across all tokens (0..5, or 999).
function matchAndRankApp(tokens, app, fields, caseSensitive, normalizeMatch, needRank) {
    var src = normalizeMatch ? getNormalizedFields(app) : ensureIndexed(app);
    var nameH = caseSensitive ? src.name : src.nameLower;
    var genH = caseSensitive ? src.genericName : src.genericLower;
    var execH = caseSensitive ? src.exec : src.execLower;
    var commH = caseSensitive ? src.comment : src.commentLower;
    var catH = caseSensitive ? src.categories : src.categoriesLower;
    var kwH = caseSensitive ? src.keywords : src.keywordsLower;
    var blob = src.allLower;
    var blobMask = src.allMask;

    var worst = 0;
    var tokenCount = tokens.length;

    for (var t = 0; t < tokenCount; t++) {
        var token = tokens[t];

        if (token.invert === 0) {
            // Fast bitmask + single-blob rejection across all fields combined (works for caseSensitive too via lowerNeedle).
            if (!blobMightMatch(token.primary, blob, blobMask) &&
                (!token.layout || !blobMightMatch(token.layout, blob, blobMask))) {
                return -1;
            }

            // Check fields in priority rank order with per-field bitmask gating and short-circuit on first match.
            var nn = src.noNewline === true;
            var rank = -1;
            if (fields.name && nameH && matchSingleValueMasked(token, nameH, src.name, src.nameMask, nn))
                rank = 0;
            else if (fields.generic && genH && matchSingleValueMasked(token, genH, src.genericName, src.genMask, nn))
                rank = 1;
            else if (fields.keywords && kwH.length && matchValueListMasked(token, kwH, src.keywords, src.kwBlob, src.kwMask, nn))
                rank = 2;
            else if (fields.categories && catH.length && matchValueListMasked(token, catH, src.categories, src.catBlob, src.catMask, nn))
                rank = 3;
            else if (fields.comment && commH && matchSingleValueMasked(token, commH, src.comment, src.commMask, nn))
                rank = 4;
            else if (fields.exec && execH && matchSingleValueMasked(token, execH, src.exec, src.execMask, nn))
                rank = 5;

            if (rank === -1)
                return -1;
            if (needRank && rank > worst)
                worst = rank;
        } else {
            // Exact drun.c drun_token_match semantics for inverted (-token) checks.
            var test = 0;
            if (fields.name && nameH)
                test = matchSingleValue(token, nameH, src.name) ? 1 : 0;
            if (test === 1 && fields.generic && genH)
                test = matchSingleValue(token, genH, src.genericName) ? 1 : 0;
            if (test === 1 && fields.exec && execH)
                test = matchSingleValue(token, execH, src.exec) ? 1 : 0;
            if (test === 1 && fields.categories && catH.length) {
                if (matchValueList(token, catH, src.categories))
                    test = 1;
            }
            if (test === 1 && fields.keywords && kwH.length) {
                if (matchValueList(token, kwH, src.keywords))
                    test = 1;
            }
            if (test === 1 && fields.comment && commH)
                test = matchSingleValue(token, commH, src.comment) ? 1 : 0;

            if (test === 0)
                return -1;

            if (needRank) {
                var best = 999;
                if (fields.name && nameH && matchSingleValue(token, nameH, src.name))
                    best = 0;
                else if (fields.generic && genH && matchSingleValue(token, genH, src.genericName))
                    best = 1;
                else if (fields.keywords && kwH.length && matchValueList(token, kwH, src.keywords))
                    best = 2;
                else if (fields.categories && catH.length && matchValueList(token, catH, src.categories))
                    best = 3;
                else if (fields.comment && commH && matchSingleValue(token, commH, src.comment))
                    best = 4;
                else if (fields.exec && execH && matchSingleValue(token, execH, src.exec))
                    best = 5;

                if (best === 999)
                    worst = 999;
                else if (best > worst)
                    worst = best;
            }
        }
    }

    return worst;
}

function getCharCodeClass(code, ch) {
    if (code <= 127) {
        if (code >= 97 && code <= 122)
            return CC_LOWER;
        if (code >= 65 && code <= 90)
            return CC_UPPER;
        if (code >= 48 && code <= 57)
            return CC_DIGIT;
        return CC_NON_WORD;
    }
    var lo = ch.toLowerCase();
    var hi = ch.toUpperCase();
    if (lo !== hi)
        return ch === lo ? CC_LOWER : CC_UPPER;
    return CC_NON_WORD;
}

function getScoreFor(prev, curr) {
    if (prev === CC_NON_WORD && curr !== CC_NON_WORD)
        return WORD_START_SCORE;
    if ((prev === CC_LOWER && curr === CC_UPPER) || (prev !== CC_DIGIT && curr === CC_DIGIT))
        return CAMEL_SCORE;
    if (curr === CC_NON_WORD)
        return NON_WORD_SCORE;
    return 0;
}

// Prepare a pattern once per query for fast repeated fuzzy/levenshtein scoring.
function prepareQueryPattern(pattern, caseSensitive) {
    var str = String(pattern || "");
    var astral = hasSurrogate(str);
    var cmp = caseSensitive ? str : str.toLowerCase();
    var clean = cmp.replace(/\s+/g, "");
    var codes = null;
    var cmpCodes = null;
    var i;
    if (!astral) {
        codes = new Int32Array(clean.length);
        for (i = 0; i < clean.length; i++)
            codes[i] = clean.charCodeAt(i);
        if (clean === cmp) {
            cmpCodes = codes;
        } else {
            cmpCodes = new Int32Array(cmp.length);
            for (i = 0; i < cmp.length; i++)
                cmpCodes[i] = cmp.charCodeAt(i);
        }
    }
    var singleCleanBit = 0;
    if (!caseSensitive && clean.length === 1) {
        var c0 = clean.charCodeAt(0);
        if (c0 >= 97 && c0 <= 122)
            singleCleanBit = 1 << (c0 - 97);
    }
    var singleCmpBit = 0;
    if (!caseSensitive && cmp.length === 1) {
        var cc0 = cmp.charCodeAt(0);
        if (cc0 >= 97 && cc0 <= 122)
            singleCmpBit = 1 << (cc0 - 97);
    }
    return {
        raw: str,
        cmp: cmp,
        clean: clean,
        codes: codes,
        cmpCodes: cmpCodes,
        singleCleanBit: singleCleanBit,
        singleCmpBit: singleCmpBit,
        astral: astral
    };
}

// Lazily build per-app BMP character codes + boundary bonus table for fzf & levenshtein scoring.
function getAppFzfData(app) {
    if (app._fzf !== undefined)
        return app._fzf;
    var sStr = app.name || "";
    if (sStr.length > FUZZY_SCORER_MAX_LENGTH || hasSurrogate(sStr)) {
        app._fzf = null;
        return null;
    }
    var slen = sStr.length;
    var sLo = app.nameLower !== undefined ? app.nameLower : sStr.toLowerCase();
    var codesLo = new Int32Array(slen);
    var codesCs = new Int32Array(slen);
    var bonuses = new Int32Array(slen);
    var prev = CC_NON_WORD;
    for (var i = 0; i < slen; i++) {
        var c = sStr.charCodeAt(i);
        codesCs[i] = c;
        codesLo[i] = sLo.charCodeAt(i);
        var cur = getCharCodeClass(c, c > 127 ? sStr.charAt(i) : "");
        bonuses[i] = getScoreFor(prev, cur);
        prev = cur;
    }
    app._fzf = {
        len: slen,
        codesLo: codesLo,
        codesCs: codesCs,
        bonuses: bonuses
    };
    return app._fzf;
}

function fuzzyEvaluatePrepared(pat, app, caseSensitive) {
    if (!pat.astral) {
        var plen = pat.codes.length;
        if (plen === 0)
            return 0;
        // Exact O(1) rejection for single ASCII letter not present in app.name.
        if (pat.singleCleanBit !== 0 && app.nameMask !== undefined && (app.nameMask & pat.singleCleanBit) === 0) {
            if ((app.name || "").length <= FUZZY_SCORER_MAX_LENGTH)
                return -MIN_SCORE;
        }
        var fzf = getAppFzfData(app);
        if (fzf !== null) {
            var slen = fzf.len;
            var sCodes = caseSensitive ? fzf.codesCs : fzf.codesLo;
            var bonuses = fzf.bonuses;
            var pCodes = pat.codes;
            var pc0 = pCodes[0];
            var si;

            // Single-character fast path: pure 31-bit SMI arithmetic, zero DP writes, zero int32 overflow.
            if (plen === 1) {
                var best1 = -1000000000;
                var lastIdx = slen - 1;
                for (si = 0; si < slen; si++) {
                    if (pc0 === sCodes[si]) {
                        var sc1 = LEADING_GAP_SCORE * si + (bonuses[si] << 1) + GAP_SCORE * (lastIdx - si);
                        if (sc1 > best1)
                            best1 = sc1;
                    }
                }
                return best1 === -1000000000 ? -MIN_SCORE : -best1;
            }

            // Use SMI-safe sentinel (-1000000000) inside DP so adding GAP_SCORE never overflows 32-bit int.
            // Worst valid score for slen <= 256 is >= -1280, far above -500000000.
            var NEG_INF = -1000000000;
            var dp = _fzfDp;
            for (var d = 0; d < slen; d++)
                dp[d] = NEG_INF;

            // First pattern char (pfirst=true, pstart=true -> multiplier = 2).
            for (si = 0; si < slen; si++) {
                if (pc0 === sCodes[si])
                    dp[si] = LEADING_GAP_SCORE * si + (bonuses[si] << 1);
            }

            // Remaining pattern chars (pfirst=false, pstart=false -> multiplier = 1).
            for (var pi = 1; pi < plen; pi++) {
                var pc = pCodes[pi];
                var uleft = 0;
                var ulefts = 0;
                var lefts = NEG_INF;

                for (si = 0; si < slen; si++) {
                    var left = dp[si];
                    var gapped = lefts + GAP_SCORE;
                    lefts = gapped > left ? gapped : left;

                    if (pc === sCodes[si]) {
                        var c1 = uleft + CONSECUTIVE_SCORE;
                        var c2 = ulefts + bonuses[si];
                        dp[si] = c1 > c2 ? c1 : c2;
                    } else {
                        dp[si] = NEG_INF;
                    }

                    uleft = left;
                    ulefts = lefts;
                }
            }

            var finalLefts = NEG_INF;
            for (si = 0; si < slen; si++) {
                var fg = finalLefts + GAP_SCORE;
                var curDp = dp[si];
                finalLefts = fg > curDp ? fg : curDp;
            }
            return finalLefts <= -500000000 ? (-MIN_SCORE - (finalLefts - NEG_INF)) : -finalLefts;
        }
    }
    return fuzzyEvaluate(pat.raw, app.name || "", caseSensitive);
}

// Fast prepared Levenshtein using precomputed Int32Array char codes + prefix/suffix stripping + 1-char O(1).
function levenshteinPrepared(pat, app, caseSensitive) {
    if (!pat.astral) {
        var nCodes = pat.cmpCodes;
        var nLen = nCodes.length;
        if (pat.singleCmpBit !== 0 && app.nameMask !== undefined && app.noSurrogateName === true) {
            var hl0 = app.name.length;
            if (hl0 === 0)
                return 1;
            return (app.nameMask & pat.singleCmpBit) !== 0 ? hl0 - 1 : hl0;
        }
        var fzf = getAppFzfData(app);
        if (fzf !== null) {
            var hLen = fzf.len;
            if (nLen === 0)
                return hLen;
            if (hLen === 0)
                return nLen;
            var hCodes = caseSensitive ? fzf.codesCs : fzf.codesLo;
            if (nLen === 1) {
                var tc = nCodes[0];
                for (var k = 0; k < hLen; k++) {
                    if (hCodes[k] === tc)
                        return hLen - 1;
                }
                return hLen;
            }

            // Strip common prefix and suffix.
            var start = 0;
            var minLen = nLen < hLen ? nLen : hLen;
            while (start < minLen && nCodes[start] === hCodes[start])
                start++;
            var nEnd = nLen;
            var hEnd = hLen;
            while (nEnd > start && hEnd > start && nCodes[nEnd - 1] === hCodes[hEnd - 1]) {
                nEnd--;
                hEnd--;
            }

            var m = nEnd - start;
            var n = hEnd - start;
            if (m === 0)
                return n;
            if (n === 0)
                return m;

            if (_levColumn.length <= m)
                _levColumn = new Int32Array(m + 64);
            var col = _levColumn;
            var y;
            for (y = 0; y <= m; y++)
                col[y] = y;

            for (var x = 1; x <= n; x++) {
                var hc = hCodes[start + x - 1];
                col[0] = x;
                var lastdiag = x - 1;
                for (y = 1; y <= m; y++) {
                    var olddiag = col[y];
                    var ins = olddiag + 1;
                    var del = col[y - 1] + 1;
                    var sub = lastdiag + (nCodes[start + y - 1] === hc ? 0 : 1);
                    var mn = ins < del ? ins : del;
                    col[y] = mn < sub ? mn : sub;
                    lastdiag = olddiag;
                }
            }
            return col[m];
        }
    }
    return levenshtein(pat.raw, app.name || "", caseSensitive);
}

// helper.c rofi_scorer_fuzzy_evaluate (sorting-method fzf)
function fuzzyEvaluate(pattern, str, caseSensitive) {
    var pStr = String(pattern || "");
    var sStr = String(str || "");

    if (!hasSurrogate(pStr) && !hasSurrogate(sStr)) {
        var slen = sStr.length;
        if (slen > FUZZY_SCORER_MAX_LENGTH)
            return -MIN_SCORE;

        var pClean = pStr.replace(/\s+/g, "");
        var plen = pClean.length;
        if (plen === 0)
            return 0;

        var pCmp = caseSensitive ? pClean : pClean.toLowerCase();
        var sCmp = caseSensitive ? sStr : sStr.toLowerCase();

        var score = _fzfScore;
        var dp = _fzfDp;
        var prev = CC_NON_WORD;
        for (var si = 0; si < slen; si++) {
            dp[si] = MIN_SCORE;
            var code = sStr.charCodeAt(si);
            var cur = getCharCodeClass(code, code > 127 ? sStr.charAt(si) : "");
            score[si] = getScoreFor(prev, cur);
            prev = cur;
        }

        var pc0 = pCmp.charCodeAt(0);
        for (si = 0; si < slen; si++) {
            if (pc0 === sCmp.charCodeAt(si))
                dp[si] = LEADING_GAP_SCORE * si + score[si] * PATTERN_START_MULTIPLIER;
        }

        for (var pi = 1; pi < plen; pi++) {
            var pc = pCmp.charCodeAt(pi);
            var uleft = 0;
            var ulefts = 0;
            var lefts = MIN_SCORE;

            for (si = 0; si < slen; si++) {
                var left = dp[si];
                var gapped = lefts + GAP_SCORE;
                lefts = gapped > left ? gapped : left;

                if (pc === sCmp.charCodeAt(si)) {
                    var c1 = uleft + CONSECUTIVE_SCORE;
                    var c2 = ulefts + score[si];
                    dp[si] = c1 > c2 ? c1 : c2;
                } else {
                    dp[si] = MIN_SCORE;
                }

                uleft = left;
                ulefts = lefts;
            }
        }

        var finalLefts = MIN_SCORE;
        for (si = 0; si < slen; si++) {
            var fg = finalLefts + GAP_SCORE;
            var curDp = dp[si];
            finalLefts = fg > curDp ? fg : curDp;
        }
        return -finalLefts;
    }

    // Fallback path for strings containing astral Unicode code points.
    var patternChars = toCodePoints(pStr).filter(function(ch) { return !/\s/.test(ch); });
    var strChars = toCodePoints(sStr);
    var uSlen = strChars.length;
    var uPlen = patternChars.length;

    if (uSlen > FUZZY_SCORER_MAX_LENGTH)
        return -MIN_SCORE;
    if (uPlen === 0)
        return 0;

    var uScore = _fzfScore;
    var uDp = _fzfDp;
    var uPrev = CC_NON_WORD;
    for (var usi = 0; usi < uSlen; usi++) {
        uDp[usi] = MIN_SCORE;
        var uch = strChars[usi];
        var uCur = uch.length === 1 ? getCharCodeClass(uch.charCodeAt(0), uch) : CC_NON_WORD;
        uScore[usi] = getScoreFor(uPrev, uCur);
        uPrev = uCur;
    }

    var uPfirst = true;
    var uPstart = true;
    for (var upi = 0; upi < uPlen; upi++) {
        var upc = caseSensitive ? patternChars[upi] : patternChars[upi].toLowerCase();
        var uuleft = 0;
        var uulefts = 0;
        var ulefts = MIN_SCORE;
        var uMult = uPstart ? PATTERN_START_MULTIPLIER : PATTERN_NON_START_MULTIPLIER;

        for (usi = 0; usi < uSlen; usi++) {
            var uleft = uDp[usi];
            ulefts = Math.max(ulefts + GAP_SCORE, uleft);
            var usc = caseSensitive ? strChars[usi] : strChars[usi].toLowerCase();

            if (upc === usc) {
                var utScore = uScore[usi] * uMult;
                uDp[usi] = uPfirst
                    ? LEADING_GAP_SCORE * usi + utScore
                    : Math.max(uuleft + CONSECUTIVE_SCORE, uulefts + utScore);
            } else {
                uDp[usi] = MIN_SCORE;
            }

            uuleft = uleft;
            uulefts = ulefts;
        }

        uPfirst = false;
        uPstart = false;
    }

    var uFinal = MIN_SCORE;
    for (usi = 0; usi < uSlen; usi++)
        uFinal = Math.max(uFinal + GAP_SCORE, uDp[usi]);
    return -uFinal;
}

// helper.c levenshtein (sorting-method normal)
function levenshtein(needle, haystack, caseSensitive) {
    var nStr = String(needle || "");
    var hStr = String(haystack || "");

    if (!hasSurrogate(nStr) && !hasSurrogate(hStr)) {
        var nLen = nStr.length;
        var hLen = hStr.length;
        if (nLen === 0)
            return hLen;
        if (hLen === 0)
            return nLen;

        var nCmp = caseSensitive ? nStr : nStr.toLowerCase();
        var hCmp = caseSensitive ? hStr : hStr.toLowerCase();

        if (nLen === 1)
            return hCmp.indexOf(nCmp) !== -1 ? hLen - 1 : hLen;

        if (_levColumn.length <= nLen)
            _levColumn = new Int32Array(nLen + 64);
        var col = _levColumn;

        for (var y = 0; y <= nLen; y++)
            col[y] = y;

        for (var x = 1; x <= hLen; x++) {
            var hc = hCmp.charCodeAt(x - 1);
            col[0] = x;
            var lastdiag = x - 1;

            for (y = 1; y <= nLen; y++) {
                var olddiag = col[y];
                var ins = olddiag + 1;
                var del = col[y - 1] + 1;
                var sub = lastdiag + (nCmp.charCodeAt(y - 1) === hc ? 0 : 1);
                var m = ins < del ? ins : del;
                col[y] = m < sub ? m : sub;
                lastdiag = olddiag;
            }
        }

        return col[nLen];
    }

    var needleChars = toCodePoints(caseSensitive ? nStr : nStr.toLowerCase());
    var haystackChars = toCodePoints(caseSensitive ? hStr : hStr.toLowerCase());
    var needleLen = needleChars.length;
    var haystackLen = haystackChars.length;

    if (needleLen === 0)
        return haystackLen;

    if (_levColumn.length <= needleLen)
        _levColumn = new Int32Array(needleLen + 64);
    var column = _levColumn;
    for (var uy = 0; uy <= needleLen; uy++)
        column[uy] = uy;

    for (var ux = 1; ux <= haystackLen; ux++) {
        var haystackChar = haystackChars[ux - 1];
        column[0] = ux;
        var ulastdiag = ux - 1;

        for (uy = 1; uy <= needleLen; uy++) {
            var uolddiag = column[uy];
            var uins = uolddiag + 1;
            var udel = column[uy - 1] + 1;
            var usub = ulastdiag + (needleChars[uy - 1] === haystackChar ? 0 : 1);
            var um = uins < udel ? uins : udel;
            column[uy] = um < usub ? um : usub;
            ulastdiag = uolddiag;
        }
    }

    return column[needleLen];
}

function completionName(app) {
    return app.name || "";
}

function desktopIdForApp(app) {
    if (!app)
        return "";
    if (app.id !== undefined)
        return app.id;
    if (!app.entry)
        return "";
    return app.entry.id || "";
}

// rofi3.druncache format: "{score} {desktop_id}\n" (history.c / drun.c)
var DEFAULT_DRUN_HISTORY_SIZE = 25;

function parseDrunHistoryEntries(text) {
    var entries = [];
    if (!text)
        return entries;

    var lines = String(text).split("\n");
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line)
            continue;

        var spaceAt = line.indexOf(" ");
        if (spaceAt <= 0)
            continue;

        var index = parseInt(line.slice(0, spaceAt), 10);
        var desktopId = line.slice(spaceAt + 1).trim();
        if (!isNaN(index) && desktopId)
            entries.push({ index: index, id: desktopId });
    }

    return entries;
}

function parseDrunHistory(text) {
    var map = {};
    var entries = parseDrunHistoryEntries(text);

    // drun.c get_apps_history: sort_index = length - line_index
    for (var i = 0; i < entries.length; i++)
        map[entries[i].id] = entries.length - i;

    return map;
}

// history.c history_set + __history_write_element_list
function recordDrunLaunch(cacheText, desktopId, maxSize) {
    if (!desktopId)
        return cacheText || "";

    var limit = maxSize !== undefined ? maxSize : DEFAULT_DRUN_HISTORY_SIZE;
    var list = parseDrunHistoryEntries(cacheText);
    var maxIndex = 0;

    for (var i = list.length - 1; i >= 0; i--) {
        if (list[i].id === desktopId)
            list.splice(i, 1);
        else if (list[i].index > maxIndex)
            maxIndex = list[i].index;
    }

    list.unshift({ index: maxIndex + 1, id: desktopId });

    list.sort(function(a, b) {
        return b.index - a.index;
    });

    if (list.length > limit)
        list = list.slice(0, limit);

    if (list.length === 0)
        return "";

    var minValue = list[list.length - 1].index;
    var lines = [];
    for (var j = 0; j < list.length; j++)
        lines.push(String(list[j].index - minValue) + " " + list[j].id);

    return lines.join("\n") + "\n";
}

function historySortIndex(app, historyMap) {
    if (!historyMap)
        return -1;

    var id = app.id !== undefined ? app.id : desktopIdForApp(app);
    if (!id)
        return -1;

    var v = historyMap[id];
    if (v !== undefined)
        return v;

    var idDesktop = app.idDesktop;
    if (idDesktop === undefined)
        idDesktop = id.indexOf(".desktop") === -1 ? id + ".desktop" : "";
    if (idDesktop) {
        v = historyMap[idDesktop];
        if (v !== undefined)
            return v;
    }

    var base = app.idBase;
    if (base === undefined) {
        var slashAt = id.lastIndexOf("/");
        base = slashAt >= 0 ? id.slice(slashAt + 1) : id;
    }
    v = historyMap[base];
    return v !== undefined ? v : -1;
}

function compareAppNames(a, b) {
    if (a.nameOrder !== undefined && b.nameOrder !== undefined)
        return a.nameOrder - b.nameOrder;
    return compareNames(completionName(a), completionName(b));
}

// drun.c drun_int_sort_list + get_apps_history
function sortApplicationsLikeRofi(applications, historyMap) {
    var len = applications.length;
    var items = new Array(len);

    for (var i = 0; i < len; i++) {
        items[i] = {
            app: applications[i],
            hist: historySortIndex(applications[i], historyMap)
        };
    }

    items.sort(function(a, b) {
        if (a.hist !== b.hist)
            return b.hist - a.hist;
        return compareAppNames(a.app, b.app);
    });

    var sorted = new Array(len);
    for (var j = 0; j < len; j++)
        sorted[j] = items[j].app;
    return sorted;
}

function sortDistance(pattern, text, options) {
    var caseSensitive = optionValue(options, "caseSensitive", false) === true;
    var method = optionValue(options, "sortingMethod", "normal");

    if (method === "fzf")
        return fuzzyEvaluate(pattern, text, caseSensitive);

    return levenshtein(pattern, text, caseSensitive);
}

function prepareApplication(entry) {
    var name = entry.name || "";
    var genericName = entry.genericName || "";
    var exec = entry.execString || "";
    var categories = entry.categories ? Array.from(entry.categories) : [];
    var keywords = entry.keywords ? Array.from(entry.keywords) : [];
    var comment = entry.comment || "";

    var nameLower = name.toLowerCase();
    var genericLower = genericName.toLowerCase();
    var execLower = exec.toLowerCase();
    var commentLower = comment.toLowerCase();
    var catLen = categories.length;
    var categoriesLower = new Array(catLen);
    for (var i = 0; i < catLen; i++)
        categoriesLower[i] = categories[i] ? String(categories[i]).toLowerCase() : "";
    var kwLen = keywords.length;
    var keywordsLower = new Array(kwLen);
    for (var j = 0; j < kwLen; j++)
        keywordsLower[j] = keywords[j] ? String(keywords[j]).toLowerCase() : "";

    var catBlob = joinLowerList(categoriesLower);
    var kwBlob = joinLowerList(keywordsLower);
    var allLower = buildAllLower(nameLower, genericLower, execLower, catBlob, kwBlob, commentLower);

    var nameMask = asciiBitmask(nameLower);
    var genMask = asciiBitmask(genericLower);
    var execMask = asciiBitmask(execLower);
    var commMask = asciiBitmask(commentLower);
    var catMask = asciiBitmask(catBlob);
    var kwMask = asciiBitmask(kwBlob);

    var id = entry.id || "";
    var slashAt = id.lastIndexOf("/");
    var idBase = slashAt >= 0 ? id.slice(slashAt + 1) : id;
    var idDesktop = id && id.indexOf(".desktop") === -1 ? id + ".desktop" : "";

    return {
        name: name,
        genericName: genericName,
        exec: exec,
        categories: categories,
        keywords: keywords,
        comment: comment,
        nameLower: nameLower,
        genericLower: genericLower,
        execLower: execLower,
        commentLower: commentLower,
        categoriesLower: categoriesLower,
        keywordsLower: keywordsLower,
        catBlob: catBlob,
        kwBlob: kwBlob,
        allLower: allLower,
        nameMask: nameMask,
        genMask: genMask,
        execMask: execMask,
        commMask: commMask,
        catMask: catMask,
        kwMask: kwMask,
        allMask: nameMask | genMask | execMask | commMask | catMask | kwMask,
        noNewline: allLower.indexOf("\n") === -1 && allLower.indexOf("\r") === -1,
        noSurrogateName: !hasSurrogate(name),
        id: id,
        idDesktop: idDesktop,
        idBase: idBase,
        entry: entry,
        result: {
            id: id,
            title: name,
            kind: "app",
            icon: entry.icon || "",
            entry: entry
        },
        _norm: null,
        _fzf: undefined
    };
}

function addIdMapKey(idMap, key, idx) {
    if (!key)
        return;
    var existing = idMap[key];
    if (existing === undefined) {
        idMap[key] = idx;
    } else if (typeof existing === "number") {
        if (existing !== idx)
            idMap[key] = [existing, idx];
    } else {
        existing.push(idx);
    }
}

// Pre-sorts prepared apps by name once, stamps nameOrder ranks, and prepares O(1) history lookup map.
function indexApplications(preparedApps) {
    var sorted = preparedApps.slice();
    var len = sorted.length;
    var idMap = {};
    if (len > 0) {
        sorted.sort(function(a, b) {
            return compareNames(a.name, b.name);
        });
        var rank = 0;
        var a0 = sorted[0];
        a0.nameOrder = 0;
        addIdMapKey(idMap, a0.id, 0);
        addIdMapKey(idMap, a0.idDesktop, 0);
        addIdMapKey(idMap, a0.idBase, 0);
        for (var i = 1; i < len; i++) {
            var cur = sorted[i];
            if (compareNames(sorted[i - 1].name, cur.name) !== 0)
                rank = i;
            cur.nameOrder = rank;
            addIdMapKey(idMap, cur.id, i);
            addIdMapKey(idMap, cur.idDesktop, i);
            addIdMapKey(idMap, cur.idBase, i);
        }
    }
    sorted._indexedByName = true;
    sorted._idMap = idMap;
    sorted._histStamp = new Int32Array(len);
    sorted._histVal = new Int32Array(len);
    sorted._histEpoch = 0;
    sorted._invIdx = null;
    sorted._normInvIdx = null;
    return sorted;
}

function parseMatchFields(spec) {
    if (!spec || spec === "all")
        return ALL_MATCH_FIELDS;

    var cached = _matchFieldsCache[spec];
    if (cached)
        return cached;

    var enabled = {
        name: false,
        generic: false,
        exec: false,
        categories: false,
        keywords: false,
        comment: false
    };

    var parts = spec.split(/[,#]/);
    for (var i = 0; i < parts.length; i++) {
        var part = parts[i].trim().toLowerCase();
        if (part === "name")
            enabled.name = true;
        else if (part === "generic")
            enabled.generic = true;
        else if (part === "exec")
            enabled.exec = true;
        else if (part === "categories")
            enabled.categories = true;
        else if (part === "keywords")
            enabled.keywords = true;
        else if (part === "comment")
            enabled.comment = true;
    }

    _matchFieldsCache[spec] = enabled;
    return enabled;
}

function search(query, applications, options) {
    var trimmed = (query || "").trim();
    if (trimmed.length === 0)
        return [];

    var matchingMethod = "normal";
    var caseSensitive = false;
    var normalizeMatch = false;
    var tokenize = true;
    var sort = false;
    var sortingMethod = "normal";
    var matchingNegateChar = "-";
    var fields = DEFAULT_MATCH_FIELDS;
    var useDrunHistory = true;
    var preferNameMatch = true;
    var historyMap = null;
    var returnResults = false;

    if (options) {
        if (options.matchingMethod !== undefined)
            matchingMethod = options.matchingMethod;
        if (options.caseSensitive !== undefined)
            caseSensitive = options.caseSensitive;
        if (options.normalizeMatch !== undefined)
            normalizeMatch = options.normalizeMatch;
        if (options.tokenize !== undefined)
            tokenize = options.tokenize;
        if (options.sort !== undefined)
            sort = options.sort;
        if (options.sortingMethod !== undefined)
            sortingMethod = options.sortingMethod;
        if (options.matchingNegateChar !== undefined)
            matchingNegateChar = options.matchingNegateChar;
        if (options.matchFieldsSpec !== undefined)
            fields = parseMatchFields(options.matchFieldsSpec);
        if (options.matchFields !== undefined)
            fields = options.matchFields;
        if (options.useDrunHistory === false)
            useDrunHistory = false;
        if (options.preferNameMatch === false)
            preferNameMatch = false;
        if (options.drunHistory)
            historyMap = options.drunHistory;
        if (options.returnResults === true)
            returnResults = true;
    }

    var tokenOptions = {
        matchingMethod: matchingMethod,
        caseSensitive: caseSensitive,
        normalizeMatch: normalizeMatch,
        tokenize: tokenize,
        matchingNegateChar: matchingNegateChar
    };

    var tokens = createTokens(trimmed, tokenOptions);
    var tokenCount = tokens.length;
    if (tokenCount === 0)
        return [];

    var appLen = applications.length;
    if (appLen === 0)
        return [];

    var isIndexed = applications._indexedByName === true;
    var cands = isIndexed ? selectCandidates(tokens, applications, normalizeMatch, caseSensitive) : null;
    if (cands !== null && cands.length === 0)
        return [];

    var iterLen = cands !== null ? cands.length : appLen;
    var i, r, k, appIdx;

    // Ultra-fast O(candidates) bucketed path when apps are pre-sorted by nameOrder and distance sorting is off.
    if (!sort && isIndexed) {
        var histEpoch = (preferNameMatch || useDrunHistory) ? prepareHistoryStamps(applications, historyMap) : 0;
        var hStamp = applications._histStamp;
        var hVal = applications._histVal;

        // Check if we can use zero-call inlined fast paths for single positive token (no layout).
        var fastSingleNormal = (matchingMethod === "normal" && !caseSensitive && !normalizeMatch && tokenCount === 1
            && tokens[0].invert === 0 && tokens[0].layout === null && tokens[0].primary.canListBlob);
        var fastSingleFuzzy = (matchingMethod === "fuzzy" && !caseSensitive && !normalizeMatch && tokenCount === 1
            && tokens[0].invert === 0 && tokens[0].layout === null && tokens[0].primary.needleChars !== null);

        if (preferNameMatch) {
            var h0 = [], h1 = [], h2 = [], h3 = [], h4 = [], h5 = [], h6 = [];
            var p0 = [], p1 = [], p2 = [], p3 = [], p4 = [], p5 = [], p6 = [];
            var hBuckets = [h0, h1, h2, h3, h4, h5, h6];
            var pBuckets = [p0, p1, p2, p3, p4, p5, p6];

            if (fastSingleNormal) {
                var pm = tokens[0].primary;
                var needle = pm.needle;
                var mask = pm.mask;
                var sBit = pm.singleLetterBit;
                var fName = fields.name;
                var fGen = fields.generic;
                var fKw = fields.keywords;
                var fCat = fields.categories;
                var fComm = fields.comment;
                var fExec = fields.exec;

                if (sBit !== 0) {
                    // Exact 1-letter a-z bitmask fast path: ZERO indexOf calls!
                    for (i = 0; i < iterLen; i++) {
                        appIdx = cands !== null ? cands[i] : i;
                        var appS = applications[appIdx];
                        var rankS = -1;
                        if (fName && (appS.nameMask & sBit) !== 0)
                            rankS = 0;
                        else if (fGen && (appS.genMask & sBit) !== 0)
                            rankS = 1;
                        else if (fKw && (appS.kwMask & sBit) !== 0)
                            rankS = 2;
                        else if (fCat && (appS.catMask & sBit) !== 0)
                            rankS = 3;
                        else if (fComm && (appS.commMask & sBit) !== 0)
                            rankS = 4;
                        else if (fExec && (appS.execMask & sBit) !== 0)
                            rankS = 5;
                        else
                            continue;

                        if (histEpoch !== 0 && hStamp[appIdx] === histEpoch)
                            hBuckets[rankS].push({ app: appS, hist: hVal[appIdx] });
                        else
                            pBuckets[rankS].push(returnResults ? appS.result : appS.entry);
                    }
                } else {
                    for (i = 0; i < iterLen; i++) {
                        appIdx = cands !== null ? cands[i] : i;
                        var appF = applications[appIdx];
                        if (mask !== 0 && (appF.allMask & mask) !== mask)
                            continue;
                        var rankF = -1;
                        if (fName && (mask === 0 || (appF.nameMask & mask) === mask) && appF.nameLower.indexOf(needle) !== -1)
                            rankF = 0;
                        else if (fGen && (mask === 0 || (appF.genMask & mask) === mask) && appF.genericLower.indexOf(needle) !== -1)
                            rankF = 1;
                        else if (fKw && (mask === 0 || (appF.kwMask & mask) === mask) && appF.kwBlob.indexOf(needle) !== -1)
                            rankF = 2;
                        else if (fCat && (mask === 0 || (appF.catMask & mask) === mask) && appF.catBlob.indexOf(needle) !== -1)
                            rankF = 3;
                        else if (fComm && (mask === 0 || (appF.commMask & mask) === mask) && appF.commentLower.indexOf(needle) !== -1)
                            rankF = 4;
                        else if (fExec && (mask === 0 || (appF.execMask & mask) === mask) && appF.execLower.indexOf(needle) !== -1)
                            rankF = 5;
                        else
                            continue;

                        if (histEpoch !== 0 && hStamp[appIdx] === histEpoch)
                            hBuckets[rankF].push({ app: appF, hist: hVal[appIdx] });
                        else
                            pBuckets[rankF].push(returnResults ? appF.result : appF.entry);
                    }
                }
            } else if (fastSingleFuzzy) {
                var fpm = tokens[0].primary;
                var fChars = fpm.needleChars;
                var fMask = fpm.mask;
                var fzName = fields.name;
                var fzGen = fields.generic;
                var fzKw = fields.keywords;
                var fzCat = fields.categories;
                var fzComm = fields.comment;
                var fzExec = fields.exec;

                for (i = 0; i < iterLen; i++) {
                    appIdx = cands !== null ? cands[i] : i;
                    var appZ = applications[appIdx];
                    if (fMask !== 0 && (appZ.allMask & fMask) !== fMask)
                        continue;
                    var rankZ;
                    if (appZ.noNewline === true) {
                        rankZ = -1;
                        if (fzName && (fMask === 0 || (appZ.nameMask & fMask) === fMask) && isSubsequenceChars(fChars, appZ.nameLower))
                            rankZ = 0;
                        else if (fzGen && (fMask === 0 || (appZ.genMask & fMask) === fMask) && isSubsequenceChars(fChars, appZ.genericLower))
                            rankZ = 1;
                        else if (fzKw && (fMask === 0 || (appZ.kwMask & fMask) === fMask) && isSubsequenceChars(fChars, appZ.kwBlob) && anySubsequenceChars(fChars, appZ.keywordsLower))
                            rankZ = 2;
                        else if (fzCat && (fMask === 0 || (appZ.catMask & fMask) === fMask) && isSubsequenceChars(fChars, appZ.catBlob) && anySubsequenceChars(fChars, appZ.categoriesLower))
                            rankZ = 3;
                        else if (fzComm && (fMask === 0 || (appZ.commMask & fMask) === fMask) && isSubsequenceChars(fChars, appZ.commentLower))
                            rankZ = 4;
                        else if (fzExec && (fMask === 0 || (appZ.execMask & fMask) === fMask) && isSubsequenceChars(fChars, appZ.execLower))
                            rankZ = 5;
                    } else {
                        rankZ = matchAndRankApp(tokens, appZ, fields, false, false, true);
                    }
                    if (rankZ === -1)
                        continue;
                    if (histEpoch !== 0 && hStamp[appIdx] === histEpoch)
                        hBuckets[rankZ].push({ app: appZ, hist: hVal[appIdx] });
                    else
                        pBuckets[rankZ].push(returnResults ? appZ.result : appZ.entry);
                }
            } else {
                for (i = 0; i < iterLen; i++) {
                    appIdx = cands !== null ? cands[i] : i;
                    var appB = applications[appIdx];
                    var rankB = matchAndRankApp(tokens, appB, fields, caseSensitive, normalizeMatch, true);
                    if (rankB === -1)
                        continue;
                    var bIdx = rankB <= 5 ? rankB : 6;
                    if (histEpoch !== 0 && hStamp[appIdx] === histEpoch)
                        hBuckets[bIdx].push({ app: appB, hist: hVal[appIdx] });
                    else
                        pBuckets[bIdx].push(returnResults ? appB.result : appB.entry);
                }
            }

            var outB = [];
            for (r = 0; r < 7; r++) {
                var hb = hBuckets[r];
                if (hb.length > 1) {
                    hb.sort(function(a, b) {
                        if (a.hist !== b.hist)
                            return b.hist - a.hist;
                        return a.app.nameOrder - b.app.nameOrder;
                    });
                }
                for (k = 0; k < hb.length; k++)
                    outB.push(returnResults ? hb[k].app.result : hb[k].app.entry);
                var pb = pBuckets[r];
                for (k = 0; k < pb.length; k++)
                    outB.push(pb[k]);
            }
            return outB;
        }

        // preferNameMatch === false: history first (if enabled), then nameOrder (already sorted).
        var histOnly = [];
        var plainOnly = [];
        var checkHist = useDrunHistory && histEpoch !== 0;
        for (i = 0; i < iterLen; i++) {
            appIdx = cands !== null ? cands[i] : i;
            var appP = applications[appIdx];
            if (matchAndRankApp(tokens, appP, fields, caseSensitive, normalizeMatch, false) === -1)
                continue;
            if (checkHist && hStamp[appIdx] === histEpoch) {
                histOnly.push({ app: appP, hist: hVal[appIdx] });
                continue;
            }
            plainOnly.push(returnResults ? appP.result : appP.entry);
        }
        if (histOnly.length === 0)
            return plainOnly;
        if (histOnly.length > 1) {
            histOnly.sort(function(a, b) {
                if (a.hist !== b.hist)
                    return b.hist - a.hist;
                return a.app.nameOrder - b.app.nameOrder;
            });
        }
        var outP = new Array(histOnly.length + plainOnly.length);
        for (k = 0; k < histOnly.length; k++)
            outP[k] = returnResults ? histOnly[k].app.result : histOnly[k].app.entry;
        for (k = 0; k < plainOnly.length; k++)
            outP[histOnly.length + k] = plainOnly[k];
        return outP;
    }

    var useFzf = sortingMethod === "fzf";
    var remappedQuery = sort ? remapRussianKeyboard(trimmed) : trimmed;
    var hasRemapped = sort && remappedQuery !== trimmed;
    var patMain = sort ? prepareQueryPattern(trimmed, caseSensitive) : null;
    var patRemap = hasRemapped ? prepareQueryPattern(remappedQuery, caseSensitive) : null;

    // Zero-allocation native numeric sort when sort === true on indexed apps (appLen <= 65536).
    if (sort && isIndexed && appLen <= 65536) {
        if (_sortKeys.length < iterLen)
            _sortKeys = new Float64Array(iterLen + 128);
        var keys = _sortKeys;
        var count = 0;
        var sortSingleBit = (matchingMethod === "normal" && !caseSensitive && !normalizeMatch && tokenCount === 1
            && tokens[0].invert === 0 && tokens[0].layout === null) ? tokens[0].primary.singleLetterBit : 0;
        var sfName = fields.name;
        var sfGen = fields.generic;
        var sfKw = fields.keywords;
        var sfCat = fields.categories;
        var sfComm = fields.comment;
        var sfExec = fields.exec;

        for (i = 0; i < iterLen; i++) {
            appIdx = cands !== null ? cands[i] : i;
            var appSrt = applications[appIdx];
            if (sortSingleBit !== 0) {
                var matchedBit = (sfName && (appSrt.nameMask & sortSingleBit) !== 0)
                    || (sfGen && (appSrt.genMask & sortSingleBit) !== 0)
                    || (sfKw && (appSrt.kwMask & sortSingleBit) !== 0)
                    || (sfCat && (appSrt.catMask & sortSingleBit) !== 0)
                    || (sfComm && (appSrt.commMask & sortSingleBit) !== 0)
                    || (sfExec && (appSrt.execMask & sortSingleBit) !== 0);
                if (!matchedBit)
                    continue;
            } else if (matchAndRankApp(tokens, appSrt, fields, caseSensitive, normalizeMatch, false) === -1) {
                continue;
            }

            var dist;
            if (useFzf) {
                dist = fuzzyEvaluatePrepared(patMain, appSrt, caseSensitive);
                if (hasRemapped) {
                    var remFzf = fuzzyEvaluatePrepared(patRemap, appSrt, caseSensitive);
                    if (remFzf < dist)
                        dist = remFzf;
                }
            } else {
                dist = levenshteinPrepared(patMain, appSrt, caseSensitive);
                if (hasRemapped) {
                    var remLev = levenshteinPrepared(patRemap, appSrt, caseSensitive);
                    if (remLev < dist)
                        dist = remLev;
                }
            }
            // Pack (distance + 2^31) in high bits and appIdx (already nameOrder-sorted) in low 16 bits.
            keys[count++] = (dist + 2147483648) * 65536 + appIdx;
        }

        if (count === 0)
            return [];
        if (count > 1)
            sortFloat64Prefix(keys, count);

        var outS = new Array(count);
        if (returnResults) {
            for (r = 0; r < count; r++)
                outS[r] = applications[keys[r] % 65536].result;
        } else {
            for (k = 0; k < count; k++)
                outS[k] = applications[keys[k] % 65536].entry;
        }
        return outS;
    }

    var needRank = !sort && preferNameMatch;
    var results = [];

    for (i = 0; i < iterLen; i++) {
        appIdx = cands !== null ? cands[i] : i;
        var app = applications[appIdx];
        var fieldRank = matchAndRankApp(tokens, app, fields, caseSensitive, normalizeMatch, needRank);
        if (fieldRank === -1)
            continue;

        var distance = appIdx;
        if (sort) {
            if (useFzf) {
                distance = fuzzyEvaluatePrepared(patMain, app, caseSensitive);
                if (hasRemapped) {
                    var remappedFzf = fuzzyEvaluatePrepared(patRemap, app, caseSensitive);
                    if (remappedFzf < distance)
                        distance = remappedFzf;
                }
            } else {
                distance = levenshteinPrepared(patMain, app, caseSensitive);
                if (hasRemapped) {
                    var remappedDist = levenshteinPrepared(patRemap, app, caseSensitive);
                    if (remappedDist < distance)
                        distance = remappedDist;
                }
            }
        }

        results.push({
            app: app,
            fieldRank: fieldRank,
            hist: historyMap ? historySortIndex(app, historyMap) : -1,
            distance: distance
        });
    }

    var resLen = results.length;
    if (resLen === 0)
        return [];

    if (resLen > 1) {
        if (sort) {
            results.sort(function(a, b) {
                if (a.distance !== b.distance)
                    return a.distance - b.distance;
                return compareAppNames(a.app, b.app);
            });
        } else if (preferNameMatch) {
            results.sort(function(a, b) {
                if (a.fieldRank !== b.fieldRank)
                    return a.fieldRank - b.fieldRank;
                if (a.hist !== b.hist)
                    return b.hist - a.hist;
                return compareAppNames(a.app, b.app);
            });
        } else if (useDrunHistory && historyMap) {
            results.sort(function(a, b) {
                if (a.hist !== b.hist)
                    return b.hist - a.hist;
                return compareAppNames(a.app, b.app);
            });
        }
    }

    var out = new Array(resLen);
    if (returnResults) {
        for (r = 0; r < resLen; r++)
            out[r] = results[r].app.result;
    } else {
        for (k = 0; k < resLen; k++)
            out[k] = results[k].app.entry;
    }
    return out;
}
