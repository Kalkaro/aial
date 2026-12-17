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

// Reusable scratch buffers to avoid allocations in hot scoring loops.
var _levColumn = new Int32Array(256);
var _fzfScore = new Int32Array(FUZZY_SCORER_MAX_LENGTH);
var _fzfDp = new Int32Array(FUZZY_SCORER_MAX_LENGTH);

// Cached collator when Intl is available (much faster than repeated localeCompare).
var _collator = (typeof Intl !== "undefined" && Intl.Collator) ? new Intl.Collator() : null;
var _matchFieldsCache = {};

function compareNames(a, b) {
    if (a === b)
        return 0;
    return _collator ? _collator.compare(a, b) : a.localeCompare(b);
}

// 32-bit bitmask of lowercase ASCII letters (a-z -> bits 0..25) and digits (0-9 -> bits 26..31 folded).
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
    var ascii = true;
    for (var k = 0; k < str.length; k++) {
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

    if (method === "normal") {
        return {
            kind: "normal",
            raw: raw,
            options: options,
            needle: needle,
            mask: mask,
            canBlobReject: needle.indexOf("\x00") === -1,
            canMaskReject: mask !== 0,
            regex: null
        };
    }
    if (method === "fuzzy") {
        var pts = hasSurrogate(needle) ? toCodePoints(needle) : null;
        return {
            kind: "fuzzy",
            raw: raw,
            options: options,
            needle: needle,
            pts: pts,
            mask: mask,
            canBlobReject: needle.indexOf("\x00") === -1 && needle.indexOf("\n") === -1 && needle.indexOf("\r") === -1,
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
            mask: mask,
            canBlobReject: needle.indexOf("\x00") === -1,
            canMaskReject: mask !== 0,
            regex: createMatchRegex(raw, options)
        };
    }
    return {
        kind: "regex",
        raw: raw,
        options: options,
        needle: needle,
        mask: 0,
        canBlobReject: false,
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

function testMatcher(matcher, haystack, origHaystack) {
    var kind = matcher.kind;
    if (kind === "normal")
        return haystack.indexOf(matcher.needle) !== -1;
    if (kind === "fuzzy") {
        if (matcher.needle.length === 0)
            return true;
        if (haystack.indexOf("\n") === -1 && haystack.indexOf("\r") === -1) {
            return matcher.pts
                ? isSubsequencePts(matcher.pts, haystack)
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
    if (matcher.kind === "fuzzy") {
        if (matcher.needle.length === 0)
            return true;
        return matcher.pts
            ? isSubsequencePts(matcher.pts, blob)
            : isSubsequenceStr(matcher.needle, blob);
    }
    return blob.indexOf(matcher.needle) !== -1;
}

function matchSingleValue(token, haystack, origHaystack) {
    if (!haystack)
        return false;
    var match = testMatcher(token.primary, haystack, origHaystack);
    if (!match && token.layout)
        match = testMatcher(token.layout, haystack, origHaystack);
    return token.invert ? !match : match;
}

function matchValueList(token, values, origValues) {
    for (var i = 0; i < values.length; i++) {
        if (values[i] && matchSingleValue(token, values[i], origValues[i]))
            return true;
    }
    return false;
}

// Lazily build and cache normalized fields when normalizeMatch is enabled.
function getNormalizedFields(app) {
    if (app._norm)
        return app._norm;

    var name = simplifyString(app.name);
    var genericName = simplifyString(app.genericName);
    var exec = simplifyString(app.exec);
    var comment = simplifyString(app.comment);
    var categories = new Array(app.categories.length);
    var categoriesLower = new Array(app.categories.length);
    for (var i = 0; i < app.categories.length; i++) {
        categories[i] = simplifyString(app.categories[i]);
        categoriesLower[i] = categories[i].toLowerCase();
    }
    var keywords = new Array(app.keywords.length);
    var keywordsLower = new Array(app.keywords.length);
    for (var j = 0; j < app.keywords.length; j++) {
        keywords[j] = simplifyString(app.keywords[j]);
        keywordsLower[j] = keywords[j].toLowerCase();
    }

    var nameLower = name.toLowerCase();
    var genericLower = genericName.toLowerCase();
    var execLower = exec.toLowerCase();
    var commentLower = comment.toLowerCase();

    var blobParts = [];
    if (nameLower) blobParts.push(nameLower);
    if (genericLower) blobParts.push(genericLower);
    if (execLower) blobParts.push(execLower);
    for (i = 0; i < categoriesLower.length; i++)
        if (categoriesLower[i]) blobParts.push(categoriesLower[i]);
    for (j = 0; j < keywordsLower.length; j++)
        if (keywordsLower[j]) blobParts.push(keywordsLower[j]);
    if (commentLower) blobParts.push(commentLower);

    var allLower = blobParts.join("\x00");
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
        allLower: allLower,
        allMask: asciiBitmask(allLower)
    };
    return app._norm;
}

// Ensure pre-indexed lowercase fields exist even if a caller passed an unprepared object.
function ensureIndexed(app) {
    if (app.allLower !== undefined)
        return app;
    var name = app.name || "";
    var genericName = app.genericName || "";
    var exec = app.exec || "";
    var comment = app.comment || "";
    var categories = app.categories || [];
    var keywords = app.keywords || [];
    var nameLower = name.toLowerCase();
    var genericLower = genericName.toLowerCase();
    var execLower = exec.toLowerCase();
    var commentLower = comment.toLowerCase();
    var categoriesLower = new Array(categories.length);
    for (var i = 0; i < categories.length; i++)
        categoriesLower[i] = categories[i] ? String(categories[i]).toLowerCase() : "";
    var keywordsLower = new Array(keywords.length);
    for (var j = 0; j < keywords.length; j++)
        keywordsLower[j] = keywords[j] ? String(keywords[j]).toLowerCase() : "";
    var blobParts = [];
    if (nameLower) blobParts.push(nameLower);
    if (genericLower) blobParts.push(genericLower);
    if (execLower) blobParts.push(execLower);
    for (i = 0; i < categoriesLower.length; i++)
        if (categoriesLower[i]) blobParts.push(categoriesLower[i]);
    for (j = 0; j < keywordsLower.length; j++)
        if (keywordsLower[j]) blobParts.push(keywordsLower[j]);
    if (commentLower) blobParts.push(commentLower);
    var allLower = blobParts.join("\x00");
    app.nameLower = nameLower;
    app.genericLower = genericLower;
    app.execLower = execLower;
    app.commentLower = commentLower;
    app.categoriesLower = categoriesLower;
    app.keywordsLower = keywordsLower;
    app.allLower = allLower;
    app.allMask = asciiBitmask(allLower);
    return app;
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
            // Fast bitmask + single-blob rejection across all fields combined.
            if (!caseSensitive) {
                if (!blobMightMatch(token.primary, blob, blobMask) &&
                    (!token.layout || !blobMightMatch(token.layout, blob, blobMask))) {
                    return -1;
                }
            }

            // Check fields in priority rank order and short-circuit on the first match.
            var rank = -1;
            if (fields.name && nameH && matchSingleValue(token, nameH, src.name))
                rank = 0;
            else if (fields.generic && genH && matchSingleValue(token, genH, src.genericName))
                rank = 1;
            else if (fields.keywords && kwH.length && matchValueList(token, kwH, src.keywords))
                rank = 2;
            else if (fields.categories && catH.length && matchValueList(token, catH, src.categories))
                rank = 3;
            else if (fields.comment && commH && matchSingleValue(token, commH, src.comment))
                rank = 4;
            else if (fields.exec && execH && matchSingleValue(token, execH, src.exec))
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
    if (!astral) {
        codes = new Int32Array(clean.length);
        for (var i = 0; i < clean.length; i++)
            codes[i] = clean.charCodeAt(i);
    }
    return {
        raw: str,
        cmp: cmp,
        clean: clean,
        codes: codes,
        astral: astral
    };
}

// Lazily build per-app BMP character codes + boundary bonus table for fzf scoring.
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
        var fzf = getAppFzfData(app);
        if (fzf !== null) {
            var slen = fzf.len;
            var plen = pat.codes.length;
            if (plen === 0)
                return 0;
            var sCodes = caseSensitive ? fzf.codesCs : fzf.codesLo;
            var bonuses = fzf.bonuses;
            var pCodes = pat.codes;
            var dp = _fzfDp;
            for (var d = 0; d < slen; d++)
                dp[d] = MIN_SCORE;

            // First pattern char (pfirst=true, pstart=true -> multiplier = 2).
            var pc0 = pCodes[0];
            for (var si = 0; si < slen; si++) {
                if (pc0 === sCodes[si])
                    dp[si] = LEADING_GAP_SCORE * si + bonuses[si] * PATTERN_START_MULTIPLIER;
            }

            // Remaining pattern chars (pfirst=false, pstart=false -> multiplier = 1).
            for (var pi = 1; pi < plen; pi++) {
                var pc = pCodes[pi];
                var uleft = 0;
                var ulefts = 0;
                var lefts = MIN_SCORE;

                for (si = 0; si < slen; si++) {
                    var left = dp[si];
                    var gapped = lefts + GAP_SCORE;
                    lefts = gapped > left ? gapped : left;

                    if (pc === sCodes[si]) {
                        var c1 = uleft + CONSECUTIVE_SCORE;
                        var c2 = ulefts + bonuses[si];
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
    }
    return fuzzyEvaluate(pat.raw, app.name || "", caseSensitive);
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
    var categoriesLower = new Array(categories.length);
    for (var i = 0; i < categories.length; i++)
        categoriesLower[i] = categories[i] ? String(categories[i]).toLowerCase() : "";
    var keywordsLower = new Array(keywords.length);
    for (var j = 0; j < keywords.length; j++)
        keywordsLower[j] = keywords[j] ? String(keywords[j]).toLowerCase() : "";

    var blobParts = [];
    if (nameLower) blobParts.push(nameLower);
    if (genericLower) blobParts.push(genericLower);
    if (execLower) blobParts.push(execLower);
    for (i = 0; i < categoriesLower.length; i++)
        if (categoriesLower[i]) blobParts.push(categoriesLower[i]);
    for (j = 0; j < keywordsLower.length; j++)
        if (keywordsLower[j]) blobParts.push(keywordsLower[j]);
    if (commentLower) blobParts.push(commentLower);

    var allLower = blobParts.join("\x00");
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
        allLower: allLower,
        allMask: asciiBitmask(allLower),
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

// Pre-sorts prepared apps by name once and stamps nameOrder ranks, enabling O(N) bucketed search without per-keystroke sorting.
function indexApplications(preparedApps) {
    var sorted = preparedApps.slice();
    var len = sorted.length;
    if (len > 0) {
        sorted.sort(function(a, b) {
            return compareNames(a.name, b.name);
        });
        var rank = 0;
        sorted[0].nameOrder = 0;
        for (var i = 1; i < len; i++) {
            if (compareNames(sorted[i - 1].name, sorted[i].name) !== 0)
                rank = i;
            sorted[i].nameOrder = rank;
        }
    }
    sorted._indexedByName = true;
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
    if (tokens.length === 0)
        return [];

    var appLen = applications.length;
    var i, r, k;

    // Ultra-fast O(N) bucketed path when apps are pre-sorted by nameOrder and distance sorting is off.
    if (!sort && applications._indexedByName === true) {
        if (preferNameMatch) {
            // 7 buckets: ranks 0..5 + 999 (index 6). Non-history apps are already in exact sorted order!
            var h0 = [], h1 = [], h2 = [], h3 = [], h4 = [], h5 = [], h6 = [];
            var p0 = [], p1 = [], p2 = [], p3 = [], p4 = [], p5 = [], p6 = [];
            var hBuckets = [h0, h1, h2, h3, h4, h5, h6];
            var pBuckets = [p0, p1, p2, p3, p4, p5, p6];

            for (i = 0; i < appLen; i++) {
                var appB = applications[i];
                var rankB = matchAndRankApp(tokens, appB, fields, caseSensitive, normalizeMatch, true);
                if (rankB === -1)
                    continue;
                var bIdx = rankB <= 5 ? rankB : 6;
                var hIdx = historyMap ? historySortIndex(appB, historyMap) : -1;
                if (hIdx >= 0)
                    hBuckets[bIdx].push({ app: appB, hist: hIdx });
                else
                    pBuckets[bIdx].push(returnResults ? appB.result : appB.entry);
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
        var checkHist = useDrunHistory && historyMap;
        for (i = 0; i < appLen; i++) {
            var appP = applications[i];
            if (matchAndRankApp(tokens, appP, fields, caseSensitive, normalizeMatch, false) === -1)
                continue;
            if (checkHist) {
                var hP = historySortIndex(appP, historyMap);
                if (hP >= 0) {
                    histOnly.push({ app: appP, hist: hP });
                    continue;
                }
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

    var needRank = !sort && preferNameMatch;
    var useFzf = sortingMethod === "fzf";
    var remappedQuery = sort ? remapRussianKeyboard(trimmed) : trimmed;
    var hasRemapped = sort && remappedQuery !== trimmed;
    var patMain = sort && useFzf ? prepareQueryPattern(trimmed, caseSensitive) : null;
    var patRemap = hasRemapped && useFzf ? prepareQueryPattern(remappedQuery, caseSensitive) : null;

    var results = [];

    for (i = 0; i < appLen; i++) {
        var app = applications[i];
        var fieldRank = matchAndRankApp(tokens, app, fields, caseSensitive, normalizeMatch, needRank);
        if (fieldRank === -1)
            continue;

        var distance = i;
        if (sort) {
            if (useFzf) {
                distance = fuzzyEvaluatePrepared(patMain, app, caseSensitive);
                if (hasRemapped) {
                    var remappedFzf = fuzzyEvaluatePrepared(patRemap, app, caseSensitive);
                    if (remappedFzf < distance)
                        distance = remappedFzf;
                }
            } else {
                var sortText = app.name || "";
                distance = levenshtein(trimmed, sortText, caseSensitive);
                if (hasRemapped) {
                    var remappedDist = levenshtein(remappedQuery, sortText, caseSensitive);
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
