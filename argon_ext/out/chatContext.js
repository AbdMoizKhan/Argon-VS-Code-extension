"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.gatherContext = gatherContext;
const indexer_1 = require("./indexer");
async function gatherContext(ctx, userText) {
    const q = userText.trim();
    if (!q)
        return { snippets: [], citations: [], contextBlock: '' };
    const top = await (0, indexer_1.searchSnippets)(ctx, q, 8);
    const citations = top.map((s, i) => ({ id: i + 1, file: s.file, lines: s.lines }));
    const clip = (s) => (s.length > 1200 ? s.slice(0, 1200) + '\n…' : s);
    const ctxText = top
        .map((s, i) => `[${i + 1}] ${s.file}:${s.lines[0]}-${s.lines[1]}\n${clip(s.text)}`)
        .join('\n\n');
    const contextBlock = top.length
        ? `Relevant repository context (snippets with citations):\n${ctxText}\n\nUse these snippets when answering and cite them as [n].`
        : '';
    return { snippets: top, citations, contextBlock };
}
//# sourceMappingURL=chatContext.js.map