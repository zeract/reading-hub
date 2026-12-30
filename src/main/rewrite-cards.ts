import type { load } from "cheerio";

/** UI actions may have been translated literally in legacy drafts; they are never article titles. */
export function isRewriteCardAction(value:string):boolean {
  return /^(?:read (?:full (?:story|article)|more)|continue reading|阅读(?:全文|更多|(?:完整|全部)(?:文章|故事|内容))|继续阅读)$/i.test(value.trim().replace(/\s+/g," "));
}
const metadata = /^(?:[·•.\s]*)(?:(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|[A-Za-z]+\s+\d{1,2}(?:,?\s+\d{4})?)[·•.\s]*)?$/;
const headingSelector = "h1,h2,h3,h4,h5,h6";

/** Collapse a composed preview, never deduplicate links across the document. Works on sanitized DOM. */
export function normalizeRewriteCards($:ReturnType<typeof load>, mode:"collapse"|"mark"="collapse"): void {
  $(headingSelector).each((_i,node)=>{
    const heading=$(node), link=heading.closest("a[href]"), url=link.attr("href"), title=heading.text().trim();
    if(!url?.startsWith("https://") || !title)return;
    let chosen:ReturnType<typeof $>|undefined;
    for(const parent of link.parents("div,aside,section,article,figure").toArray()) {
      const box=$(parent);
      // Do not absorb surrounding prose, another preview, a table or an authored list.
      if(box.find(headingSelector).length!==1 || box.find("p,pre,table,ul,ol,blockquote").length)break;
      const same=box.find("a[href]").filter((_j,a)=>$(a).attr("href")===url);
      const cover=same.find("img").length>0;
      const action=same.toArray().some(a=>isRewriteCardAction($(a).text()));
      if(cover && action && same.length>=3){
        const remainder=box.clone();remainder.find("a,img,picture").remove();
        if(metadata.test(remainder.text().trim()))chosen=box;
      }
    }
    if(!chosen)return;
    if(mode==="mark")chosen.attr("data-reader-card","true");
    else chosen.replaceWith($("<p>").append($("<a>").attr("href",url).text(title)));
  });
}
